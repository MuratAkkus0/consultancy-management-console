import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull, type SQL } from "drizzle-orm";
import createHttpError from "http-errors";
import {
  consultantAssignmentsTable,
  db,
  documentsTable,
  documentTypesTable,
  s3DeletionQueuesTable,
} from "../../db/index.js";
import { logger } from "../../lib/logger.js";
import { assertStudentExists } from "../../lib/service-helpers.js";
import { storage } from "../../lib/storage.js";
import {
  checkConfirmedObject,
  discardRejectedUpload,
  matchesDeclaration,
  STORED_FILE_CHANGED_MESSAGE,
  UPLOAD_EXPIRED_MESSAGE,
} from "../../lib/upload-verification.js";
import {
  notifyDocumentReviewed,
  notifyDocumentUploaded,
} from "./documents.notifications.js";
import type {
  ConsultantCreateDocumentDTO,
  CreateDocumentDTO,
  DocumentQuery,
  MyDocumentQuery,
  ReviewDocumentDTO,
} from "./documents.types.js";
import { MAX_DOCUMENT_SIZE_BYTES } from "./documents.validators.js";

const log = logger.child({ module: "documents" });

// What API responses expose about a document. documentKey stays internal
const documentColumns = {
  id: true,
  studentId: true,
  uploadedById: true,
  documentTypeId: true,
  status: true,
  reviewStatus: true,
  documentName: true,
  mimeType: true,
  sizeBytes: true,
  createdAt: true,
  updatedAt: true,
} as const;

const documentTypeColumns = { id: true, code: true, name: true } as const;

// INSERT-precondition guard
const assertDocumentType = async (id: string) => {
  const documentType = await db.query.documentTypesTable.findFirst({
    where: and(
      eq(documentTypesTable.id, id),
      isNull(documentTypesTable.deletedAt),
    ),
    columns: { id: true, code: true },
  });

  if (!documentType) {
    throw createHttpError(404, "Document type not found.");
  }
  return documentType;
};

// Consultant scoping, the document's owner must be actively assigned to this consultant.
//  Inlined into WHEREs so an unassigned student's documents are unreachable by construction.
const ownedByAssignedStudent = (consultantId: string) =>
  inArray(
    documentsTable.studentId,
    db
      .select({ id: consultantAssignmentsTable.studentId })
      .from(consultantAssignmentsTable)
      .where(
        and(
          eq(consultantAssignmentsTable.consultantId, consultantId),
          isNull(consultantAssignmentsTable.deletedAt),
        ),
      ),
  );

// INSERT-precondition guard: a consultant may only act on a student actively
// assigned to them. 404 (not 403) so an unassigned student is indistinguishable
// from a non-existent one.
const assertStudentAssignedToConsultant = async (
  consultantId: string,
  studentId: string,
) => {
  const assignment = await db.query.consultantAssignmentsTable.findFirst({
    where: and(
      eq(consultantAssignmentsTable.consultantId, consultantId),
      eq(consultantAssignmentsTable.studentId, studentId),
      isNull(consultantAssignmentsTable.deletedAt),
    ),
    columns: { studentId: true },
  });

  if (!assignment) {
    throw createHttpError(404, "Student not found.");
  }
};

const applyReviewStatus = async (
  scope: SQL | undefined,
  reviewStatus: ReviewDocumentDTO["reviewStatus"],
) =>
  db.transaction(async (tx) => {
    const [current] = await tx
      .select()
      .from(documentsTable)
      .where(scope)
      .for("update");

    if (!current) {
      throw createHttpError(404, "Document not found.");
    }

    if (current.reviewStatus === reviewStatus) {
      return { document: current, changed: false };
    }

    const [updated] = await tx
      .update(documentsTable)
      .set({ reviewStatus })
      .where(eq(documentsTable.id, current.id))
      .returning();

    return { document: updated!, changed: true };
  });

const paginatedList = async (
  where: SQL | undefined,
  page: number,
  limit: number,
) => {
  const offset = (page - 1) * limit;

  const [data, total] = await Promise.all([
    db.query.documentsTable.findMany({
      limit,
      offset,
      where,
      orderBy: (documents, { desc }) => [desc(documents.createdAt)],
      columns: documentColumns,
      with: { documentType: { columns: documentTypeColumns } },
    }),
    db.$count(documentsTable, where),
  ]);

  return { data, total };
};

// Strips the storage address (documentKey, bucket) and the internal integrity
// columns before a row leaves the service.
const toResponse = <
  T extends {
    documentKey: string;
    bucket?: string | null;
    storedEtag?: string | null;
    integrityFailedAt?: Date | null;
  },
>(
  document: T,
) => {
  const {
    documentKey: _key,
    bucket: _bucket,
    storedEtag: _etag,
    integrityFailedAt: _flag,
    ...rest
  } = document;
  return rest;
};

const FILE_EXT_BY_MIME = {
  "application/pdf": "pdf",
  "image/jpeg": "jpg",
  "image/png": "png",
} as const;

// A row's object must sit under its own student's prefix. The key is built by
// this service, so a mismatch means corrupted data or tampering: refuse to
// read or delete across owners (AKK-810, Aegis A4).
const assertKeyBelongsToOwner = (document: {
  id: string;
  studentId: string;
  documentKey: string;
  bucket: string | null;
}) => {
  // Rows from before AKK-810 (no bucket) keep their old behaviour.
  if (!document.bucket) return;
  if (!document.documentKey.startsWith(`private/students/${document.studentId}/`)) {
    log.error(
      { documentId: document.id },
      "document key does not match its owner; storage access refused",
    );
    throw createHttpError(500, "Internal server error");
  }
};

// Step 2 of the upload flow, shared by every role. `scope` carries the role's
// access rule; everything else is identical. We only believe the client after
// asking S3 what is really there, otherwise a dishonest or broken client could
// flip a ghost (or oversized, or mistyped) row to "uploaded".
const confirmUpload = async (scope: SQL | undefined) => {
  const document = await db.query.documentsTable.findFirst({ where: scope });

  if (!document) {
    throw createHttpError(404, "Document not found.");
  }

  // Confirming twice is not an error — the second call just reports the
  // state that already holds (idempotent).
  if (document.status === "uploaded") {
    return toResponse(document);
  }

  assertKeyBelongsToOwner(document);
  const head = await storage.headObject(document.documentKey, document.bucket);
  if (!head.exists) {
    throw createHttpError(409, "The file has not been uploaded yet.");
  }

  if (!matchesDeclaration(head, document, MAX_DOCUMENT_SIZE_BYTES)) {
    // Soft-delete the pending row (the status enum has no "rejected" value),
    // so the client starts a fresh upload. The row goes first: if the S3
    // delete then fails we have an unreachable orphan, never a live row.
    await db
      .update(documentsTable)
      .set({ deletedAt: new Date() })
      .where(and(scope, eq(documentsTable.status, "pending")));
    await discardRejectedUpload(document.documentKey, document.bucket);

    throw createHttpError(
      422,
      "The uploaded file does not match the declared size/type. Please upload it again.",
    );
  }

  const [updated] = await db
    .update(documentsTable)
    // The ETag pins exactly the bytes checked above (AKK-178 F1).
    .set({ status: "uploaded", storedEtag: head.etag ?? null })
    .where(and(scope, eq(documentsTable.status, "pending")))
    .returning();

  // 0 rows: either a parallel confirm already set it to uploaded
  // (idempotent), or the pending-upload cleanup removed the row in between
  // and queued its key for deletion. Re-read to tell the two apart; never
  // report success for a row that is gone.
  if (!updated) {
    const current = await db.query.documentsTable.findFirst({ where: scope });
    if (current?.status === "uploaded") {
      return toResponse(current);
    }
    throw createHttpError(409, UPLOAD_EXPIRED_MESSAGE);
  }

  // No ETag means no integrity pin: downloads of this row skip the
  // changed-object check. Rare (S3 always sends one), so make it visible.
  // IDs only, never the key or file name (AKK-195).
  if (!head.etag) {
    log.warn(
      { documentId: updated.id, studentId: updated.studentId },
      "confirm stored no ETag; integrity pin missing for this document",
    );
  }

  notifyDocumentUploaded(updated);

  return toResponse(updated);
};

const downloadColumns = {
  id: true,
  studentId: true,
  documentKey: true,
  bucket: true,
  documentName: true,
  storedEtag: true,
  integrityFailedAt: true,
} as const;

// Hands out a download URL only for the exact object confirm verified. If the
// bytes under the key were replaced after confirm (a presigned POST stays
// usable for its TTL), the row is flagged and never served again.
const signDownload = async (
  document:
    | {
        id: string;
        studentId: string;
        documentKey: string;
        bucket: string | null;
        documentName: string;
        storedEtag: string | null;
        integrityFailedAt: Date | null;
      }
    | undefined,
) => {
  if (!document) {
    throw createHttpError(404, "Document not found.");
  }
  if (document.integrityFailedAt) {
    throw createHttpError(409, STORED_FILE_CHANGED_MESSAGE);
  }

  assertKeyBelongsToOwner(document);
  const check = await checkConfirmedObject(
    document.documentKey,
    document.storedEtag,
    document.bucket,
  );
  if (check === "missing") {
    throw createHttpError(404, "Document not found.");
  }
  if (check === "changed") {
    await db
      .update(documentsTable)
      .set({ integrityFailedAt: new Date() })
      .where(
        and(
          eq(documentsTable.id, document.id),
          isNull(documentsTable.integrityFailedAt),
        ),
      );
    log.error(
      { documentId: document.id, objectKey: document.documentKey },
      "stored object changed after confirm; download refused, row flagged",
    );
    throw createHttpError(409, STORED_FILE_CHANGED_MESSAGE);
  }

  const url = await storage.getDownloadUrl(
    document.documentKey,
    document.documentName,
    document.bucket,
  );
  return { url };
};

export const documentsService = {
  // Step 1 of the upload flow: validate the intent, create the row as
  // "pending" and hand back a short-lived presigned POST the client uploads the file with.
  // The S3 key is server-generated — a client-chosen key would allow
  // overwriting someone else's object.
  createForStudent: async (studentId: string, data: CreateDocumentDTO) => {
    const { code } = await assertDocumentType(data.documentTypeId);
    const bucket = storage.documentsBucket();
    storage.assertAvailable(bucket);

    const documentKey = `private/students/${studentId}/documents/${code}-${randomUUID()}.${FILE_EXT_BY_MIME[data.mimeType]}`;

    const [document] = await db
      .insert(documentsTable)
      .values({
        ...data,
        studentId,
        uploadedById: studentId,
        documentKey,
        bucket,
      })
      .returning();

    const upload = await storage.getUploadUrl(
      documentKey,
      data.mimeType,
      MAX_DOCUMENT_SIZE_BYTES,
      bucket,
    );

    return { document: toResponse(document!), ...upload };
  },

  // Same intent flow as createForStudent, but a consultant uploads into an
  // assigned student's area on their behalf. The file still lives under the
  // student's key prefix (they own it); uploadedById records the consultant.
  // reviewStatus stays at its "pending" default: every upload is reviewed the
  // same way, so admin/consultant can later move it to accepted/rejected.
  createForConsultant: async (
    consultantId: string,
    data: ConsultantCreateDocumentDTO,
  ) => {
    const { studentId, ...documentData } = data;

    await assertStudentAssignedToConsultant(consultantId, studentId);
    const { code } = await assertDocumentType(documentData.documentTypeId);
    const bucket = storage.documentsBucket();
    storage.assertAvailable(bucket);

    const documentKey = `private/students/${studentId}/documents/${code}-${randomUUID()}.${FILE_EXT_BY_MIME[documentData.mimeType]}`;

    const [document] = await db
      .insert(documentsTable)
      .values({
        ...documentData,
        studentId,
        uploadedById: consultantId,
        documentKey,
        bucket,
      })
      .returning();

    const upload = await storage.getUploadUrl(
      documentKey,
      documentData.mimeType,
      MAX_DOCUMENT_SIZE_BYTES,
      bucket,
    );

    return { document: toResponse(document!), ...upload };
  },

  // Same as createForConsultant, but an admin acts on any student — there is no
  // assignment to check, only that the student exists. uploadedById records the
  // admin; reviewStatus stays at its "pending" default and is set later via the
  // review endpoint, just like every other upload.
  createForAdmin: async (
    adminId: string,
    data: ConsultantCreateDocumentDTO,
  ) => {
    const { studentId, ...documentData } = data;

    await assertStudentExists(studentId);
    const { code } = await assertDocumentType(documentData.documentTypeId);
    const bucket = storage.documentsBucket();
    storage.assertAvailable(bucket);

    const documentKey = `private/students/${studentId}/documents/${code}-${randomUUID()}.${FILE_EXT_BY_MIME[documentData.mimeType]}`;

    const [document] = await db
      .insert(documentsTable)
      .values({
        ...documentData,
        studentId,
        uploadedById: adminId,
        documentKey,
        bucket,
      })
      .returning();

    const upload = await storage.getUploadUrl(
      documentKey,
      documentData.mimeType,
      MAX_DOCUMENT_SIZE_BYTES,
      bucket,
    );

    return { document: toResponse(document!), ...upload };
  },

  // Step 2: the client reports the upload succeeded (see confirmUpload).
  confirmUploadForStudent: async (studentId: string, id: string) =>
    confirmUpload(
      and(
        eq(documentsTable.id, id),
        eq(documentsTable.studentId, studentId),
        isNull(documentsTable.deletedAt),
      ),
    ),

  // Consultant confirms an upload they started for an assigned student. Scoped
  // by assignment (not by a fixed studentId) so it can only touch documents of
  // the consultant's own students.
  confirmUploadForConsultant: async (consultantId: string, id: string) =>
    confirmUpload(
      and(
        eq(documentsTable.id, id),
        isNull(documentsTable.deletedAt),
        ownedByAssignedStudent(consultantId),
      ),
    ),

  // Admin confirms an upload for any document — scoped by id only.
  confirmUploadForAdmin: async (id: string) =>
    confirmUpload(
      and(eq(documentsTable.id, id), isNull(documentsTable.deletedAt)),
    ),

  // The student sees all of their own documents, including pending ones —
  // those are their unfinished uploads, with status telling them so.
  listForStudent: async (studentId: string, params: MyDocumentQuery) => {
    const conditions = [
      eq(documentsTable.studentId, studentId),
      isNull(documentsTable.deletedAt),
    ];
    if (params.documentTypeId)
      conditions.push(eq(documentsTable.documentTypeId, params.documentTypeId));

    return paginatedList(and(...conditions), params.page, params.limit);
  },

  // A consultant sees only uploaded documents (a pending row has no file
  // behind it) and only for students actively assigned to them.
  listForConsultant: async (consultantId: string, params: DocumentQuery) => {
    const conditions = [
      eq(documentsTable.studentId, params.studentId),
      eq(documentsTable.status, "uploaded"),
      isNull(documentsTable.deletedAt),
      ownedByAssignedStudent(consultantId),
    ];
    if (params.documentTypeId)
      conditions.push(eq(documentsTable.documentTypeId, params.documentTypeId));

    return paginatedList(and(...conditions), params.page, params.limit);
  },

  // Admin sees everything for a student, pending rows included.
  list: async (params: DocumentQuery) => {
    const conditions = [
      eq(documentsTable.studentId, params.studentId),
      isNull(documentsTable.deletedAt),
    ];
    if (params.documentTypeId) {
      conditions.push(eq(documentsTable.documentTypeId, params.documentTypeId));
    }

    return paginatedList(and(...conditions), params.page, params.limit);
  },

  getDownloadUrlForStudent: async (studentId: string, id: string) => {
    const document = await db.query.documentsTable.findFirst({
      where: and(
        eq(documentsTable.id, id),
        eq(documentsTable.studentId, studentId),
        eq(documentsTable.status, "uploaded"),
        isNull(documentsTable.deletedAt),
      ),
      columns: downloadColumns,
    });

    return signDownload(document);
  },

  getDownloadUrlForConsultant: async (consultantId: string, id: string) => {
    const document = await db.query.documentsTable.findFirst({
      where: and(
        eq(documentsTable.id, id),
        eq(documentsTable.status, "uploaded"),
        isNull(documentsTable.deletedAt),
        ownedByAssignedStudent(consultantId),
      ),
      columns: downloadColumns,
    });

    return signDownload(document);
  },

  getDownloadUrl: async (id: string) => {
    const document = await db.query.documentsTable.findFirst({
      where: and(
        eq(documentsTable.id, id),
        eq(documentsTable.status, "uploaded"),
        isNull(documentsTable.deletedAt),
      ),
      columns: downloadColumns,
    });

    return signDownload(document);
  },

  // Review is the assigned consultant's decision, scoped like every other
  // consultant query. Only uploaded documents can be reviewed — there is
  // nothing to look at behind a pending row.
  reviewByIdForConsultant: async (
    consultantId: string,
    id: string,
    data: ReviewDocumentDTO,
  ) => {
    const { document, changed } = await applyReviewStatus(
      and(
        eq(documentsTable.id, id),
        eq(documentsTable.status, "uploaded"),
        isNull(documentsTable.deletedAt),
        ownedByAssignedStudent(consultantId),
      ),
      data.reviewStatus,
    );

    if (changed) {
      notifyDocumentReviewed(consultantId, document, data.reviewStatus);
    }

    return toResponse(document);
  },

  // Admin reviews any uploaded document — no assignment scope.
  reviewById: async (adminId: string, id: string, data: ReviewDocumentDTO) => {
    const { document, changed } = await applyReviewStatus(
      and(
        eq(documentsTable.id, id),
        eq(documentsTable.status, "uploaded"),
        isNull(documentsTable.deletedAt),
      ),
      data.reviewStatus,
    );

    if (changed) {
      notifyDocumentReviewed(adminId, document, data.reviewStatus);
    }

    return toResponse(document);
  },

  // A student may remove only a document they uploaded themselves (soft
  // delete). A document a consultant placed in their area is not theirs to
  // delete — the uploadedById guard makes it a 404 for them. The S3 object is
  // deliberately kept: the row can be restored, and invisible rows can't be
  // downloaded anyway.
  softDeleteByIdForStudent: async (studentId: string, id: string) => {
    const [document] = await db
      .update(documentsTable)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(documentsTable.id, id),
          eq(documentsTable.studentId, studentId),
          eq(documentsTable.uploadedById, studentId),
          isNull(documentsTable.deletedAt),
        ),
      )
      .returning();

    if (!document) {
      throw createHttpError(404, "Document not found.");
    }

    return toResponse(document);
  },

  // A consultant may soft-delete a document only when all of these hold:
  // they uploaded it themselves (uploadedById = consultantId), it belongs to a
  // student currently assigned to them, and it is not already deleted.
  // Documents uploaded by the student, by an admin or by a previous consultant
  // are off limits; after a reassignment an admin does the cleanup (AKK-200).
  // Anything outside that scope gets the same 404 as an unknown id, so the
  // response never reveals that the document exists. Soft delete; the S3
  // object is kept.
  softDeleteByIdForConsultant: async (consultantId: string, id: string) => {
    const [document] = await db
      .update(documentsTable)
      .set({ deletedAt: new Date() })
      .where(
        and(
          eq(documentsTable.id, id),
          eq(documentsTable.uploadedById, consultantId),
          isNull(documentsTable.deletedAt),
          ownedByAssignedStudent(consultantId),
        ),
      )
      .returning();

    if (!document) {
      throw createHttpError(404, "Document not found.");
    }

    return toResponse(document);
  },

  softDeleteById: async (id: string) => {
    const [document] = await db
      .update(documentsTable)
      .set({ deletedAt: new Date() })
      .where(and(eq(documentsTable.id, id), isNull(documentsTable.deletedAt)))
      .returning();

    if (!document) {
      throw createHttpError(404, "Document not found.");
    }

    return toResponse(document);
  },

  // Hard delete removes the row first, then the S3 object. The reverse order
  // could leave a live row pointing at a deleted file, which would break
  // downloads. If S3 fails afterwards the delete has still happened, so the
  // admin gets a 200 and the key goes to the s3_deletion_queues worker, which
  // retries it (AKK-201).
  hardDeleteById: async (id: string) => {
    const [document] = await db
      .delete(documentsTable)
      .where(eq(documentsTable.id, id))
      .returning();

    if (!document) {
      throw createHttpError(404, "Document not found.");
    }

    const objectKey = document.documentKey;
    const { bucket } = document;
    if (
      Boolean(bucket) &&
      !objectKey.startsWith(`private/students/${document.studentId}/`)
    ) {
      // The row is gone. Neither delete nor queue an object that is not under
      // its owner's prefix; leave it for manual follow-up.
      log.error(
        { documentId: id },
        "hard delete: document key does not match its owner; object left in place",
      );
      return toResponse(document);
    }
    try {
      await storage.deleteObject(objectKey, bucket);
    } catch (err) {
      log.warn(
        { documentId: id, objectKey, err },
        "hard delete: s3 delete failed, queued for the deletion worker",
      );
      try {
        await db
          .insert(s3DeletionQueuesTable)
          .values({ objectKey, bucket })
          .onConflictDoNothing({ target: [s3DeletionQueuesTable.objectKey, s3DeletionQueuesTable.bucket] });
      } catch (queueErr) {
        // The row is gone, so the object is unreachable; this only leaves an
        // orphan for manual cleanup. Failing the request would not help: a
        // retry would answer 404.
        log.error(
          { documentId: id, objectKey, err: queueErr },
          "hard delete: could not queue s3 deletion",
        );
      }
    }

    return toResponse(document);
  },
};

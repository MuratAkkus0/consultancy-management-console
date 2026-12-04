import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, isNull, lt, sql, type SQL } from "drizzle-orm";
import createHttpError from "http-errors";
import {
  db,
  invoiceFileRecoveriesTable,
  invoicesTable,
} from "../../db/index.js";
import { logger } from "../../lib/logger.js";
import {
  addS3DocumentsToDeletionQueue,
  isUniqueViolation,
} from "../../lib/service-helpers.js";
import { storage, URL_TTL_SECONDS } from "../../lib/storage.js";
import {
  checkConfirmedObject,
  discardRejectedUpload,
  matchesDeclaration,
  STORED_FILE_CHANGED_MESSAGE,
  UPLOAD_EXPIRED_MESSAGE,
} from "../../lib/upload-verification.js";
import {
  buildInvoiceKey,
  INCOME_NUMBER_CHECK,
  INVOICE_TIME_ZONE,
  periodRange,
  violatedConstraint,
  type CivilMonth,
} from "./invoices.helpers.js";
import type {
  CreateInvoiceDTO,
  EditInvoiceDTO,
  InvoiceQuery,
  StartFileRecoveryDTO,
} from "./invoices.types.js";
import { MAX_INVOICE_SIZE_BYTES } from "./invoices.validators.js";

// Strips the storage address (fileKey) and the internal integrity columns
// before a row leaves the service.
const toResponse = <
  T extends {
    fileKey: string;
    storedEtag?: string | null;
    integrityFailedAt?: Date | null;
  },
>(
  invoice: T,
) => {
  const {
    fileKey: _key,
    storedEtag: _etag,
    integrityFailedAt: _flag,
    ...rest
  } = invoice;
  return rest;
};

// Column selection for reads that skip toResponse.
const hiddenColumns = {
  fileKey: false,
  storedEtag: false,
  integrityFailedAt: false,
} as const;

const REJECTED_UPLOAD_MESSAGE =
  "The uploaded file does not match the declared size/type. Please upload it again.";

const log = logger.child({ module: "invoices" });

const isDuplicateNumber = (err: unknown) =>
  isUniqueViolation(err) &&
  (violatedConstraint(err) ?? "").includes("invoice_number");

const INCOME_NUMBER_MESSAGE = "An income invoice requires an invoice number.";

// Lost race against another edit: the pre-check passed but the DB check
// constraint still fired.
const isIncomeNumberCheckViolation = (err: unknown) =>
  violatedConstraint(err) === INCOME_NUMBER_CHECK;

const duplicateNumberError = (invoiceNumber: string) =>
  createHttpError(409, `Invoice number "${invoiceNumber}" already exists.`);

// A pending, live row at this point is necessarily within its upload window
// (older ones were just recycled), so say so instead of "already exists".
const createConflictError = async (invoiceNumber: string) => {
  const existing = await db.query.invoicesTable.findFirst({
    where: eq(invoicesTable.invoiceNumber, invoiceNumber),
    columns: { uploadStatus: true, deletedAt: true },
  });
  if (existing?.uploadStatus === "pending" && existing.deletedAt === null) {
    return createHttpError(
      409,
      `An upload for invoice number "${invoiceNumber}" is already in progress. Try again in a few minutes.`,
    );
  }
  return duplicateNumberError(invoiceNumber);
};

const notFound = () => createHttpError(404, "Invoice not found.");

const NOT_UPLOADED_MESSAGE = "The file has not been uploaded yet.";

export const FILE_INTACT_MESSAGE =
  "This invoice's file is intact and cannot be replaced.";
export const RECOVERY_RACE_MESSAGE =
  "The invoice file changed while recovering. Please retry.";

// Pin the "stored bytes changed after confirm" verdict on the row, so later
// downloads refuse without asking S3 again (AKK-178 F1).
const flagIntegrityFailure = async (invoice: {
  id: string;
  fileKey: string;
}) => {
  await db
    .update(invoicesTable)
    .set({ integrityFailedAt: new Date() })
    .where(
      and(
        eq(invoicesTable.id, invoice.id),
        isNull(invoicesTable.integrityFailedAt),
      ),
    );
  log.error(
    { invoiceId: invoice.id, objectKey: invoice.fileKey },
    "stored object changed after confirm; download refused, row flagged",
  );
};

const activeScope = (id: string) =>
  and(eq(invoicesTable.id, id), isNull(invoicesTable.deletedAt));

// Berlin-local month start -> instant, resolved by Postgres so DST is right.
const berlinMonthStart = ({ year, month }: CivilMonth) =>
  sql`make_timestamp(${year}::int, ${month}::int, 1, 0, 0, 0) AT TIME ZONE ${INVOICE_TIME_ZONE}`;

export const invoicesService = {
  // Step 1 of the upload flow: create the row as "pending" and hand back a
  // short-lived presigned POST for the PDF. The key is server-generated.
  create: async (data: CreateInvoiceDTO, createdById: string) => {
    const id = randomUUID();
    const fileKey = buildInvoiceKey(data.invoiceDate, id);

    // invoice_number is unique across all rows, so an abandoned upload (still
    // pending, never confirmed) would block a retry forever. Such a row is
    // replaced, but only once its presigned URL has expired: before that the
    // upload may still complete, and a double-submit must not wipe the first
    // request's row. Uploaded or soft-deleted rows keep their number reserved.
    const uploadWindowEnd = new Date(Date.now() - URL_TTL_SECONDS * 1000);
    const invoice = await db
      .transaction(async (tx) => {
        if (data.invoiceNumber) {
          const abandoned = await tx
            .delete(invoicesTable)
            .where(
              and(
                eq(invoicesTable.invoiceNumber, data.invoiceNumber),
                eq(invoicesTable.uploadStatus, "pending"),
                isNull(invoicesTable.deletedAt),
                lt(invoicesTable.createdAt, uploadWindowEnd),
              ),
            )
            .returning({ fileKey: invoicesTable.fileKey });

          // The object may have been partially uploaded before abandonment.
          await addS3DocumentsToDeletionQueue(
            abandoned.map((row) => row.fileKey),
            tx,
          );
        }

        const [row] = await tx
          .insert(invoicesTable)
          .values({ ...data, id, fileKey, createdById })
          .returning();
        return row!;
      })
      .catch(async (err: unknown) => {
        if (data.invoiceNumber && isDuplicateNumber(err)) {
          throw await createConflictError(data.invoiceNumber);
        }
        throw err;
      });

    const upload = await storage.getUploadUrl(
      fileKey,
      data.mimeType,
      MAX_INVOICE_SIZE_BYTES,
    );

    return { invoice: toResponse(invoice), ...upload };
  },

  // Step 2: verified against S3, idempotent. Same checks as documents: we
  // only believe the client after asking S3 what is really stored.
  confirmUpload: async (id: string) => {
    const scope = activeScope(id);
    const invoice = await db.query.invoicesTable.findFirst({ where: scope });

    if (!invoice) {
      throw notFound();
    }

    if (invoice.uploadStatus === "uploaded") {
      return toResponse(invoice);
    }

    const head = await storage.headObject(invoice.fileKey);
    if (!head.exists) {
      throw createHttpError(409, NOT_UPLOADED_MESSAGE);
    }

    if (!matchesDeclaration(head, invoice, MAX_INVOICE_SIZE_BYTES)) {
      // The pending row is removed, not soft-deleted: a soft-deleted invoice
      // would keep its invoice_number reserved forever (global unique), so
      // the admin could never retry it. Same as recycling an abandoned
      // upload in create. The row goes first: if the S3 delete then fails we
      // have an unreachable orphan, never a live row.
      await db
        .delete(invoicesTable)
        .where(and(scope, eq(invoicesTable.uploadStatus, "pending")));
      await discardRejectedUpload(invoice.fileKey);

      throw createHttpError(422, REJECTED_UPLOAD_MESSAGE);
    }

    const [updated] = await db
      .update(invoicesTable)
      // The ETag pins exactly the bytes checked above (AKK-178 F1).
      .set({ uploadStatus: "uploaded", storedEtag: head.etag ?? null })
      .where(and(scope, eq(invoicesTable.uploadStatus, "pending")))
      .returning();

    // 0 rows: either a parallel confirm already set it to uploaded
    // (idempotent), or the pending-upload cleanup removed the row in between
    // and queued its key for deletion. Re-read to tell the two apart; never
    // report success for a row that is gone.
    if (!updated) {
      const current = await db.query.invoicesTable.findFirst({ where: scope });
      if (current?.uploadStatus === "uploaded") {
        return toResponse(current);
      }
      throw createHttpError(409, UPLOAD_EXPIRED_MESSAGE);
    }

    // No ETag means no integrity pin: downloads of this row skip the
    // changed-object check. Rare (S3 always sends one), so make it visible.
    // IDs only, never the key or file name (AKK-195).
    if (!head.etag) {
      log.warn(
        { invoiceId: updated.id },
        "confirm stored no ETag; integrity pin missing for this invoice",
      );
    }

    return toResponse(updated);
  },

  list: async (params: InvoiceQuery) => {
    const { page, limit, year, month, type } = params;
    const offset = (page - 1) * limit;

    const conditions: SQL[] = [
      isNull(invoicesTable.deletedAt),
      eq(invoicesTable.uploadStatus, "uploaded"),
    ];
    if (type) {
      conditions.push(eq(invoicesTable.type, type));
    }
    if (year !== undefined) {
      // Half-open range on the raw column so the invoice_date index is usable.
      const { from, to } = periodRange(year, month);
      conditions.push(
        gte(invoicesTable.invoiceDate, berlinMonthStart(from)),
        lt(invoicesTable.invoiceDate, berlinMonthStart(to)),
      );
    }
    const where = and(...conditions);

    const [data, total, summary] = await Promise.all([
      db.query.invoicesTable.findMany({
        limit,
        offset,
        where,
        orderBy: [desc(invoicesTable.invoiceDate), desc(invoicesTable.id)],
        columns: hiddenColumns,
      }),
      db.$count(invoicesTable, where),
      // Totals cover the whole filtered set, not just the current page. Grouped
      // by currency because amounts in different currencies cannot be summed.
      db
        .select({
          currency: invoicesTable.currency,
          incomeTotal: sql<string>`coalesce(sum(${invoicesTable.amount}) filter (where ${invoicesTable.type} = 'income'), 0)::numeric(14,2)::text`,
          expenseTotal: sql<string>`coalesce(sum(${invoicesTable.amount}) filter (where ${invoicesTable.type} = 'expense'), 0)::numeric(14,2)::text`,
        })
        .from(invoicesTable)
        .where(where)
        .groupBy(invoicesTable.currency)
        .orderBy(invoicesTable.currency),
    ]);

    return { data, total, summary };
  },

  getById: async (id: string) => {
    const invoice = await db.query.invoicesTable.findFirst({
      where: activeScope(id),
      columns: hiddenColumns,
    });

    if (!invoice) {
      throw notFound();
    }

    return invoice;
  },

  getDownloadUrl: async (id: string) => {
    const invoice = await db.query.invoicesTable.findFirst({
      where: activeScope(id),
    });

    if (invoice?.uploadStatus !== "uploaded") {
      throw notFound();
    }
    if (invoice.integrityFailedAt) {
      throw createHttpError(409, STORED_FILE_CHANGED_MESSAGE);
    }

    // Serve only the exact object confirm verified (AKK-178 F1).
    const check = await checkConfirmedObject(
      invoice.fileKey,
      invoice.storedEtag,
    );
    if (check === "missing") {
      throw notFound();
    }
    if (check === "changed") {
      await flagIntegrityFailure(invoice);
      throw createHttpError(409, STORED_FILE_CHANGED_MESSAGE);
    }

    const url = await storage.getDownloadUrl(invoice.fileKey, invoice.fileName);
    return { url };
  },

  // File recovery, step 1 (AKK-302): a confirmed invoice whose stored PDF is
  // damaged (ETag no longer matches) or gone gets a presigned POST for a
  // replacement under a NEW key. Nothing on the invoice changes yet; the
  // pending recovery row is the intent and, once confirmed, the audit record.
  // GoBD: the old object is never overwritten, deleted or reused.
  startFileRecovery: async (
    id: string,
    data: StartFileRecoveryDTO,
    actorId: string,
  ) => {
    const invoice = await db.query.invoicesTable.findFirst({
      where: activeScope(id),
    });
    if (!invoice) {
      throw notFound();
    }
    if (invoice.uploadStatus !== "uploaded") {
      throw createHttpError(
        409,
        "Only the file of a confirmed invoice can be recovered.",
      );
    }

    let reason: "integrity_failed" | "missing";
    if (invoice.integrityFailedAt) {
      reason = "integrity_failed";
    } else {
      const check = await storage.headObject(invoice.fileKey);
      if (!check.exists) {
        reason = "missing";
      } else if (invoice.storedEtag && check.etag !== invoice.storedEtag) {
        // Same verdict and flag as getDownloadUrl would give.
        await flagIntegrityFailure(invoice);
        reason = "integrity_failed";
      } else {
        throw createHttpError(409, FILE_INTACT_MESSAGE);
      }
    }

    // The recovery id names the object, so the key is fresh by construction:
    // never the invoice's current key, never another recovery's.
    const recoveryId = randomUUID();
    const newFileKey = buildInvoiceKey(invoice.invoiceDate, recoveryId);
    if (newFileKey === invoice.fileKey) {
      throw new Error("file recovery: new key equals the current key");
    }

    await db.insert(invoiceFileRecoveriesTable).values({
      id: recoveryId,
      invoiceId: invoice.id,
      reason,
      oldFileKey: invoice.fileKey,
      oldEtag: invoice.storedEtag,
      newFileKey,
      fileName: data.fileName,
      mimeType: data.mimeType,
      sizeBytes: data.sizeBytes,
      actorId,
    });
    log.warn(
      { invoiceId: invoice.id, recoveryId, reason },
      "invoice file recovery started",
    );

    const upload = await storage.getUploadUrl(
      newFileKey,
      data.mimeType,
      MAX_INVOICE_SIZE_BYTES,
    );
    return { recoveryId, ...upload };
  },

  // File recovery, step 2: verify the new object exactly like a normal
  // confirm, then switch the invoice to it. The key comes from the recovery
  // row, never from the client. A failed check changes nothing (the recovery
  // stays pending, so a corrected re-upload within the POST window can still
  // be confirmed).
  confirmFileRecovery: async (
    id: string,
    recoveryId: string,
    actorId: string,
  ) => {
    const invoice = await db.query.invoicesTable.findFirst({
      where: activeScope(id),
      columns: { id: true },
    });
    if (!invoice) {
      throw notFound();
    }

    const recovery = await db.query.invoiceFileRecoveriesTable.findFirst({
      where: and(
        eq(invoiceFileRecoveriesTable.id, recoveryId),
        eq(invoiceFileRecoveriesTable.invoiceId, id),
      ),
    });
    if (!recovery) {
      throw createHttpError(404, "File recovery not found.");
    }
    if (recovery.status !== "pending") {
      throw createHttpError(409, "This file recovery is already confirmed.");
    }

    const head = await storage.headObject(recovery.newFileKey);
    if (!head.exists) {
      throw createHttpError(409, NOT_UPLOADED_MESSAGE);
    }
    if (!matchesDeclaration(head, recovery, MAX_INVOICE_SIZE_BYTES)) {
      throw createHttpError(422, REJECTED_UPLOAD_MESSAGE);
    }

    const updated = await db.transaction(async (tx) => {
      // Concurrency guard: only the recovery started from the invoice's
      // current file can win. A parallel recovery that already switched the
      // key makes this match nothing.
      const [row] = await tx
        .update(invoicesTable)
        .set({
          fileKey: recovery.newFileKey,
          fileName: recovery.fileName,
          mimeType: recovery.mimeType,
          sizeBytes: recovery.sizeBytes,
          // The ETag pins exactly the bytes checked above (AKK-178 F1).
          storedEtag: head.etag ?? null,
          integrityFailedAt: null,
        })
        .where(
          and(
            activeScope(id),
            eq(invoicesTable.fileKey, recovery.oldFileKey),
          ),
        )
        .returning();
      if (!row) {
        throw createHttpError(409, RECOVERY_RACE_MESSAGE);
      }

      const [audit] = await tx
        .update(invoiceFileRecoveriesTable)
        .set({
          status: "confirmed",
          newEtag: head.etag ?? null,
          confirmedAt: new Date(),
          confirmedById: actorId,
        })
        .where(
          and(
            eq(invoiceFileRecoveriesTable.id, recovery.id),
            eq(invoiceFileRecoveriesTable.status, "pending"),
          ),
        )
        .returning({ id: invoiceFileRecoveriesTable.id });
      if (!audit) {
        throw createHttpError(409, RECOVERY_RACE_MESSAGE);
      }
      return row;
    });

    log.warn(
      {
        invoiceId: id,
        recoveryId: recovery.id,
        oldObjectKey: recovery.oldFileKey,
        newObjectKey: recovery.newFileKey,
      },
      "invoice file recovered; old object kept",
    );
    return toResponse(updated);
  },

  editById: async (id: string, data: EditInvoiceDTO) => {
    // The income-requires-number rule must hold for the merged result, which
    // the validator cannot see (e.g. type -> income on a number-less expense).
    const current = await db.query.invoicesTable.findFirst({
      where: activeScope(id),
      columns: { type: true, invoiceNumber: true },
    });

    if (!current) {
      throw notFound();
    }

    const type = data.type ?? current.type;
    const invoiceNumber =
      data.invoiceNumber !== undefined
        ? data.invoiceNumber
        : current.invoiceNumber;

    if (type === "income" && invoiceNumber === null) {
      throw createHttpError(
        400,
        "An income invoice requires an invoice number.",
      );
    }

    try {
      const [invoice] = await db
        .update(invoicesTable)
        .set(data)
        .where(activeScope(id))
        .returning();

      if (!invoice) {
        throw notFound();
      }

      return toResponse(invoice);
    } catch (err) {
      if (data.invoiceNumber && isDuplicateNumber(err)) {
        throw duplicateNumberError(data.invoiceNumber);
      }
      if (isIncomeNumberCheckViolation(err)) {
        throw createHttpError(400, INCOME_NUMBER_MESSAGE);
      }
      throw err;
    }
  },

  // The number stays reserved after deletion (global unique constraint): an
  // invoice number must never be reused. The S3 object is kept as well.
  softDeleteById: async (id: string) => {
    const [invoice] = await db
      .update(invoicesTable)
      .set({ deletedAt: new Date() })
      .where(activeScope(id))
      .returning();

    if (!invoice) {
      throw notFound();
    }

    return toResponse(invoice);
  },
};

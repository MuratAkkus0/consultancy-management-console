import createHttpError from "http-errors";
import type { DbExecutor, User, UserRole } from "../db/types.js";
import { s3DeletionQueuesTable } from "../db/schema/s3_deletion_queues.js";
import { db } from "../db/db.js";
import {
  accounts,
  applicationsTable,
  appointmentsTable,
  consultantAssignmentsTable,
  consultantProfilesTable,
  conversationsTable,
  documentsTable,
  paymentsTable,
  pushSubscriptionsTable,
  sessions,
  studentCoursesTable,
  studentProfilesTable,
  studentRequiredDocumentsTable,
  userConsentsTable,
  users,
} from "../db/index.js";
import { and, eq, isNull, ne, or } from "drizzle-orm";
import { appendErasure } from "./erasure-ledger.js";
import { storageHealth } from "./storage.js";

export function assertUserWithRole(
  user: User | undefined,
  role: UserRole,
): User | void {
  if (!user || user?.role !== role) {
    throw createHttpError(404, "User not found.");
  }
  return user;
}

// Drizzle wraps the pg DatabaseError in DrizzleQueryError; the original error
// (with its Postgres code) is kept on `cause`, so walk the chain.
const hasPgErrorCode = (err: unknown, code: string): boolean => {
  if (typeof err !== "object" || err === null) {
    return false;
  }
  if ("code" in err && err.code === code) {
    return true;
  }
  return "cause" in err && hasPgErrorCode(err.cause, code);
};

// 23505 unique_violation
export const isUniqueViolation = (err: unknown): boolean =>
  hasPgErrorCode(err, "23505");

// 23503 foreign_key_violation (e.g. a languageId/countryId that doesn't exist)
export const isForeignKeyViolation = (err: unknown): boolean =>
  hasPgErrorCode(err, "23503");

// Removes a student's documents (rows now, S3 objects through the deletion
// queue with the row's own bucket) and marks the profile, so the case can no
// longer be reopened. Shared by the retention purge and the ledger replay.
export const purgeStudentDocumentsInTx = async (
  tx: DbExecutor,
  userId: string,
) => {
  const documents = await tx
    .delete(documentsTable)
    .where(eq(documentsTable.studentId, userId))
    .returning({
      documentKey: documentsTable.documentKey,
      bucket: documentsTable.bucket,
    });
  const keys = documents.map((doc) => ({
    key: doc.documentKey,
    bucket: doc.bucket,
  }));
  await addS3DocumentsToDeletionQueue(keys, tx);
  await tx
    .update(studentProfilesTable)
    .set({ documentsPurgedAt: new Date() })
    .where(
      and(
        eq(studentProfilesTable.userId, userId),
        isNull(studentProfilesTable.documentsPurgedAt),
      ),
    );
  return { queuedKeys: keys.length };
};

// Everything a student's erasure removes beyond the account and the
// documents (AKK-813, AKK-802 G1-G3): conversations with all their messages,
// applications including the consultant's notes, appointments, assignment
// notes, course enrolments and the per-student document requests. Payments
// are kept for the statutory period: they stay linked to the (anonymised)
// user row, which is the pseudonymous id, with the free-text note removed.
// The profile row (free text, passport number, CV) is deleted by the caller.
const eraseStudentRecordsInTx = async (tx: DbExecutor, userId: string) => {
  await tx
    .delete(conversationsTable)
    .where(
      or(
        eq(conversationsTable.userAId, userId),
        eq(conversationsTable.userBId, userId),
      ),
    );
  await tx
    .delete(applicationsTable)
    .where(eq(applicationsTable.studentId, userId));
  await tx
    .delete(appointmentsTable)
    .where(eq(appointmentsTable.studentId, userId));
  await tx
    .delete(consultantAssignmentsTable)
    .where(eq(consultantAssignmentsTable.studentId, userId));
  await tx
    .delete(studentCoursesTable)
    .where(eq(studentCoursesTable.studentId, userId));
  await tx
    .delete(studentRequiredDocumentsTable)
    .where(eq(studentRequiredDocumentsTable.studentId, userId));
  await tx
    .update(paymentsTable)
    .set({ note: null })
    .where(eq(paymentsTable.studentId, userId));
};

// The erasure itself, inside a caller's transaction. Returns undefined when
// there is no such user with that role (or it is already erased), otherwise
// the scrubbed row and the S3 keys queued for deletion. Shared by
// anonymizeUser and the post-restore replay (dist/jobs/erasure-replay.js).
export const anonymizeUserInTx = async (
  tx: DbExecutor,
  userId: string,
  userRole: UserRole,
) => {
  const [user] = await tx
    .update(users)
    .set({
      name: "Deleted User",
      firstName: "Deleted",
      lastName: "User",
      email: `deleted+${userId}@deleted.invalid`,
      emailVerified: false,
      phone: null,
      image: null,
      birthDate: null,
      birthPlace: null,
      gender: null,
      timezone: null,
      status: "deleted",
    })
    .where(
      and(
        eq(users.id, userId),
        eq(users.role, userRole),
        ne(users.status, "deleted"),
      ),
    )
    .returning();

  if (!user) {
    return undefined;
  }

  await tx.delete(accounts).where(eq(accounts.userId, userId));
  await tx.delete(sessions).where(eq(sessions.userId, userId));
  await tx
    .delete(pushSubscriptionsTable)
    .where(eq(pushSubscriptionsTable.userId, userId));
  // Intake acknowledgement records (AKK-541) go with the identity.
  await tx
    .delete(userConsentsTable)
    .where(eq(userConsentsTable.userId, userId));

  const documents = await tx
    .delete(documentsTable)
    .where(eq(documentsTable.studentId, userId))
    .returning({
      documentKey: documentsTable.documentKey,
      bucket: documentsTable.bucket,
    });

  const keys = documents.map((doc) => ({
    key: doc.documentKey,
    bucket: doc.bucket,
  }));

  await addS3DocumentsToDeletionQueue(keys, tx);

  if (userRole === "student") {
    await eraseStudentRecordsInTx(tx, userId);
    await tx
      .delete(studentProfilesTable)
      .where(eq(studentProfilesTable.userId, userId));
  } else if (userRole === "consultant") {
    await tx
      .delete(consultantProfilesTable)
      .where(eq(consultantProfilesTable.userId, userId));
  }

  return { user, queuedKeys: keys.length };
};

// Account erasure (GDPR). The ledger line (AKK-542) is written and fsynced
// inside the transaction, before commit: if it cannot be written, the
// transaction rolls back and the request fails with 500 (fail closed), so no
// erasure exists that a backup restore could silently undo. A line whose
// commit then fails is harmless: the replay skips users that are not there
// or already erased.
export const anonymizeUser = async (userId: string, userRole: UserRole) => {
  return await db.transaction(async (tx) => {
    const result = await anonymizeUserInTx(tx, userId, userRole);

    if (!result) {
      throw createHttpError(404, "User not found.");
    }

    // While the firm's access is revoked the queued bytes cannot be deleted:
    // say so in the ledger (AKK-820). The queue rows stay and the worker
    // drains them once storage recovers.
    await appendErasure({
      userId,
      role: userRole,
      storageDeletionPending:
        result.queuedKeys > 0 && storageHealth.isRevoked(),
    });

    return result.user;
  });
};

// Account closure (recoverable). Mirrors anonymizeUser, but keeps identity
// (email/phone stay on the user row) and only marks things deleted instead of
// scrubbing them: status -> soft_deleted, sessions dropped, documents removed
// and queued for S3 cleanup, and the role profile is soft-deleted (a student
// also has its passport number cleared). No admin branch: closure is only for
// students and consultants, exactly like anonymizeUser.
export const softDeleteUser = async (userId: string, userRole: UserRole) => {
  return await db.transaction(async (tx) => {
    const [user] = await tx
      .update(users)
      .set({ status: "soft_deleted" })
      .where(
        and(
          eq(users.id, userId),
          eq(users.role, userRole),
          ne(users.status, "deleted"),
          ne(users.status, "soft_deleted"),
        ),
      )
      .returning();

    if (!user) {
      throw createHttpError(404, "User not found.");
    }

    await tx.delete(sessions).where(eq(sessions.userId, userId));
    await tx
      .delete(pushSubscriptionsTable)
      .where(eq(pushSubscriptionsTable.userId, userId));

    const documents = await tx
      .delete(documentsTable)
      .where(eq(documentsTable.studentId, userId))
      .returning({
        documentKey: documentsTable.documentKey,
        bucket: documentsTable.bucket,
      });

    const keys = documents.map((doc) => ({
      key: doc.documentKey,
      bucket: doc.bucket,
    }));
    await addS3DocumentsToDeletionQueue(keys, tx);

    let profile:
      | typeof studentProfilesTable.$inferSelect
      | typeof consultantProfilesTable.$inferSelect
      | undefined;

    if (userRole === "student") {
      [profile] = await tx
        .update(studentProfilesTable)
        .set({
          passportNumber: null,
          passportNumberEnc: null,
          passportNumberLast4: null,
          deletedAt: new Date(),
        })
        .where(eq(studentProfilesTable.userId, userId))
        .returning();
    } else if (userRole === "consultant") {
      [profile] = await tx
        .update(consultantProfilesTable)
        .set({ deletedAt: new Date() })
        .where(eq(consultantProfilesTable.userId, userId))
        .returning();
    }

    return { user, profile };
  });
};

// A key alone means the installation's own bucket; pass { key, bucket } for a
// document that lives in the firm's bucket (AKK-810).
export const addS3DocumentsToDeletionQueue = async (
  objectKeys: (string | { key: string; bucket?: string | null })[],
  executor: DbExecutor = db,
) => {
  if (!objectKeys.length) {
    return;
  }

  await executor.insert(s3DeletionQueuesTable).values(
    objectKeys.map((entry) => {
      if (typeof entry === "string") return { objectKey: entry };
      return entry.bucket
        ? { objectKey: entry.key, bucket: entry.bucket }
        : { objectKey: entry.key };
    }),
  );
};

// INSERT-precondition guard for admin paths that target a student by id: the
// user must exist, have the student role and not be (soft-)deleted. 404 keeps
// a non-student id indistinguishable from an unknown one.
export const assertStudentExists = async (studentId: string) => {
  const student = await db.query.users.findFirst({
    where: and(
      eq(users.id, studentId),
      eq(users.role, "student"),
      ne(users.status, "deleted"),
      ne(users.status, "soft_deleted"),
    ),
    columns: { id: true },
  });

  if (!student) {
    throw createHttpError(404, "Student not found.");
  }
};

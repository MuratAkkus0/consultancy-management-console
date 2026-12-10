import { and, asc, eq, inArray, isNull, lt, ne, or } from "drizzle-orm";
import { db } from "../../db/db.js";
import { documentsTable } from "../../db/schema/documents.js";
import { invoicesTable } from "../../db/schema/invoices.js";
import { s3DeletionQueuesTable } from "../../db/schema/s3_deletion_queues.js";
import type { DbExecutor } from "../../db/types.js";
import { config } from "../../config/config.js";
import { logger } from "../../lib/logger.js";
import { storageHealth, URL_TTL_SECONDS } from "../../lib/storage.js";

const log = logger.child({ module: "pending-upload-cleanup" });

const BATCH = 50;

// The object may have been (partially) uploaded before the client gave up, so
// its key is always queued. A key that is already queued is left alone: the
// queue row is the single source of truth for that object's deletion.
const enqueueKeys = async (
  keys: { key: string; bucket?: string | null }[],
  tx: DbExecutor,
) => {
  if (!keys.length) {
    return;
  }
  await tx
    .insert(s3DeletionQueuesTable)
    .values(
      keys.map(({ key, bucket }) =>
        bucket ? { objectKey: key, bucket } : { objectKey: key },
      ),
    )
    .onConflictDoNothing({ target: [s3DeletionQueuesTable.objectKey, s3DeletionQueuesTable.bucket] });
};

// One batch of abandoned document uploads: soft-delete the rows and queue
// their keys in the same transaction, so the DB and S3 never disagree.
//
// Rows in the firm's bucket are left alone while that storage is not "ok": a
// client that uploaded fine but could not confirm (503) would otherwise lose
// its upload to this job. They are cleaned once storage is back (AKK-810 A4).
const firmRowsBlocked = () => {
  const firm = config.storage.firm;
  if (!firm || storageHealth.state() === "ok") return undefined;
  return or(isNull(documentsTable.bucket), ne(documentsTable.bucket, firm.bucket));
};

const cleanDocumentBatch = async (cutoff: Date) =>
  db.transaction(async (tx) => {
    const rows = await tx
      .select({
        id: documentsTable.id,
        key: documentsTable.documentKey,
        bucket: documentsTable.bucket,
      })
      .from(documentsTable)
      .where(
        and(
          eq(documentsTable.status, "pending"),
          isNull(documentsTable.deletedAt),
          lt(documentsTable.createdAt, cutoff),
          firmRowsBlocked(),
        ),
      )
      .orderBy(asc(documentsTable.createdAt))
      .limit(BATCH)
      .for("update", { skipLocked: true });

    if (rows.length) {
      await tx
        .update(documentsTable)
        .set({ deletedAt: new Date() })
        .where(
          inArray(
            documentsTable.id,
            rows.map((r) => r.id),
          ),
        );
      await enqueueKeys(rows, tx);
    }
    return rows.length;
  });

// Abandoned invoice uploads are hard-deleted, not soft-deleted: a soft-deleted
// invoice keeps its invoice_number reserved forever (global unique), which
// would block the admin from ever retrying that number. This matches what
// invoicesService.create already does when it recycles an abandoned row.
const cleanInvoiceBatch = async (cutoff: Date) =>
  db.transaction(async (tx) => {
    const rows = await tx
      .select({ id: invoicesTable.id, key: invoicesTable.fileKey })
      .from(invoicesTable)
      .where(
        and(
          eq(invoicesTable.uploadStatus, "pending"),
          isNull(invoicesTable.deletedAt),
          lt(invoicesTable.createdAt, cutoff),
        ),
      )
      .orderBy(asc(invoicesTable.createdAt))
      .limit(BATCH)
      .for("update", { skipLocked: true });

    if (rows.length) {
      await tx.delete(invoicesTable).where(
        inArray(
          invoicesTable.id,
          rows.map((r) => r.id),
        ),
      );
      await enqueueKeys(rows, tx);
    }
    return rows.length;
  });

const drain = async (
  cleanBatch: (cutoff: Date) => Promise<number>,
  cutoff: Date,
) => {
  let total = 0;
  for (;;) {
    const n = await cleanBatch(cutoff);
    total += n;
    if (n < BATCH) {
      return total;
    }
  }
};

// A pending row older than the presigned URL lifetime plus a safety margin can
// no longer be completed by its client: the upload was abandoned. Returns the
// number of rows cleaned per table. Logs counts only, never keys or names.
export const cleanupPendingUploads = async ({
  marginSeconds = config.pendingUploadCleanup.marginSeconds,
  now = new Date(),
}: { marginSeconds?: number; now?: Date } = {}) => {
  const cutoff = new Date(
    now.getTime() - (URL_TTL_SECONDS + marginSeconds) * 1000,
  );

  const documents = await drain(cleanDocumentBatch, cutoff);
  const invoices = await drain(cleanInvoiceBatch, cutoff);

  const result = { documents, invoices };
  if (documents + invoices > 0) {
    log.info(result, "abandoned pending uploads cleaned up");
  } else {
    log.debug(result, "abandoned pending uploads cleaned up");
  }
  return result;
};

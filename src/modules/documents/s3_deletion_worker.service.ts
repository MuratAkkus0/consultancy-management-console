import { and, asc, eq, inArray, lt, lte } from "drizzle-orm";
import createHttpError from "http-errors";
import { db } from "../../db/db.js";
import { s3DeletionQueuesTable } from "../../db/schema/s3_deletion_queues.js";
import { storage } from "../../lib/storage.js";
import { logger } from "../../lib/logger.js";
import { STORAGE_UNAVAILABLE_CODE } from "../../lib/storage-errors.js";
import { MAX_ATTEMPTS } from "./s3_deletion_queue.constants.js";

export { MAX_ATTEMPTS };

const log = logger.child({ module: "s3-deletion-worker" });
const BASE_DELAY_MS = 1000 * 60;
const LEASE_MS = BASE_DELAY_MS * 5;
const BATCH = 50;
// A queued deletion that cannot run because the firm's access is gone is
// retried this slowly, without using up its attempts (AKK-810 A4).
const BLOCKED_DELAY_MS = 30 * 60_000;
export const BLOCKED_STORAGE_UNAVAILABLE = "storage_unavailable";

const isStorageUnavailable = (err: unknown) =>
  createHttpError.isHttpError(err) &&
  (err as { code?: unknown }).code === STORAGE_UNAVAILABLE_CODE;

const backoffMs = (attempts: number) => BASE_DELAY_MS * 2 ** attempts;

const claimBatch = async () => {
  const claimedRecords = await db.transaction(async (tx) => {
    const rows = await tx
      .select()
      .from(s3DeletionQueuesTable)
      .where(
        and(
          lte(s3DeletionQueuesTable.nextAttemptAt, new Date()),
          lt(s3DeletionQueuesTable.attempts, MAX_ATTEMPTS),
        ),
      )
      .orderBy(asc(s3DeletionQueuesTable.createdAt))
      .limit(BATCH)
      .for("update", { skipLocked: true });

    if (rows.length) {
      await tx
        .update(s3DeletionQueuesTable)
        .set({
          nextAttemptAt: new Date(Date.now() + LEASE_MS),
        })
        .where(
          inArray(
            s3DeletionQueuesTable.id,
            rows.map((r) => r.id),
          ),
        );
    }
    return rows;
  });

  return claimedRecords;
};

// Drains due rows batch by batch. When `signal` is aborted (shutdown), the
// batch in progress finishes and no further batch is claimed; whatever is left
// is picked up by the next run after restart.
export const processS3DeletionQueue = async (signal?: AbortSignal) => {
  let processed = 0;
  let blocked = 0;

  while (!signal?.aborted) {
    const rows = await claimBatch();
    if (rows.length === 0) break;
    for (const row of rows) {
      try {
        await storage.deleteObject(row.objectKey, row.bucket);
      } catch (error) {
        if (isStorageUnavailable(error)) {
          // Revoked or refused: keep the row, retry later, do not count the
          // attempt, so it never becomes a dead letter. The alert says
          // "storage revoked", not "deletion failed".
          await db
            .update(s3DeletionQueuesTable)
            .set({
              blockedReason: BLOCKED_STORAGE_UNAVAILABLE,
              lastError: "storage unavailable",
              nextAttemptAt: new Date(Date.now() + BLOCKED_DELAY_MS),
            })
            .where(eq(s3DeletionQueuesTable.id, row.id));
          blocked += 1;
          continue;
        }
        const attempts = row.attempts + 1;
        await db
          .update(s3DeletionQueuesTable)
          .set({
            lastError: String(error),
            nextAttemptAt: new Date(Date.now() + backoffMs(attempts)),
            attempts,
            blockedReason: null,
          })
          .where(eq(s3DeletionQueuesTable.id, row.id));

        // Object keys are opaque ids (private/students/<uuid>/documents/...),
        // never file names, user names or emails.
        log.warn(
          {
            stage: "s3_delete",
            objectKey: row.objectKey,
            attempts,
            err: error,
          },
          "s3 object deletion failed",
        );
        if (attempts >= MAX_ATTEMPTS) {
          log.error(
            { id: row.id, objectKey: row.objectKey, attempts },
            "s3 object deletion gave up; row left as dead letter",
          );
        }
        continue;
      }

      // The object is gone. A failure here is a DB problem, not an S3 one, so
      // it does not count towards MAX_ATTEMPTS: the row keeps its claim lease
      // and is retried after it expires (DeleteObject on a missing key
      // succeeds, so the retry only removes the row).
      try {
        await db
          .delete(s3DeletionQueuesTable)
          .where(eq(s3DeletionQueuesTable.id, row.id));
        processed += 1;
      } catch (error) {
        log.warn(
          {
            stage: "row_delete",
            id: row.id,
            attempts: row.attempts,
            err: error,
          },
          "s3 deletion queue row delete failed",
        );
      }
    }
  }

  if (blocked > 0) {
    log.warn(
      { blocked },
      "storage revoked: queued s3 deletions kept for a later retry",
    );
  }
  if (processed > 0) {
    log.info({ processed }, "s3 deletion queue processed");
  } else {
    log.debug({ processed }, "s3 deletion queue processed");
  }
  return processed;
};

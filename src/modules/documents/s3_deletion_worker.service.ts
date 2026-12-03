import { and, asc, eq, inArray, lt, lte } from "drizzle-orm";
import { db } from "../../db/db.js";
import { s3DeletionQueuesTable } from "../../db/schema/s3_deletion_queues.js";
import { storage } from "../../lib/storage.js";
import { logger } from "../../lib/logger.js";

const log = logger.child({ module: "s3-deletion-worker" });

// A row that reaches this many failed attempts is no longer claimed: it stays
// in the table as a dead letter for manual follow-up.
export const MAX_ATTEMPTS = 5;
const BASE_DELAY_MS = 1000 * 60;
const LEASE_MS = BASE_DELAY_MS * 5;
const BATCH = 50;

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

export const processS3DeletionQueue = async () => {
  let processed = 0;

  for (;;) {
    const rows = await claimBatch();
    if (rows.length === 0) break;
    for (const row of rows) {
      try {
        await storage.deleteObject(row.objectKey);
        await db
          .delete(s3DeletionQueuesTable)
          .where(eq(s3DeletionQueuesTable.id, row.id));
        processed += 1;
      } catch (error) {
        const attempts = row.attempts + 1;
        await db
          .update(s3DeletionQueuesTable)
          .set({
            lastError: String(error),
            nextAttemptAt: new Date(Date.now() + backoffMs(attempts)),
            attempts,
          })
          .where(eq(s3DeletionQueuesTable.id, row.id));

        // Object keys are opaque ids (private/students/<uuid>/documents/...),
        // never file names, user names or emails.
        log.warn(
          { objectKey: row.objectKey, attempts, err: error },
          "s3 object deletion failed",
        );
        if (attempts >= MAX_ATTEMPTS) {
          log.error(
            { id: row.id, objectKey: row.objectKey, attempts },
            "s3 object deletion gave up; row left as dead letter",
          );
        }
      }
    }
  }

  if (processed > 0) {
    log.info({ processed }, "s3 deletion queue processed");
  } else {
    log.debug({ processed }, "s3 deletion queue processed");
  }
  return processed;
};

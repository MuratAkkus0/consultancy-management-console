import { count, eq } from "drizzle-orm";
import { db } from "../../db/db.js";
import { s3DeletionQueuesTable } from "../../db/schema/s3_deletion_queues.js";
import { config } from "../../config/config.js";
import { storageHealth } from "../../lib/storage.js";
import { BLOCKED_STORAGE_UNAVAILABLE } from "../documents/s3_deletion_worker.service.js";

// What the admin banner shows (AKK-820). State, a generic reason code, the
// time of the last change and the number of deletions waiting for storage.
// Never a bucket, role ARN or account id: only the fields built here leave.
export const storageStatusService = {
  get: async () => {
    const [row] = await db
      .select({ n: count() })
      .from(s3DeletionQueuesTable)
      .where(
        eq(s3DeletionQueuesTable.blockedReason, BLOCKED_STORAGE_UNAVAILABLE),
      );
    const { state, reason, since } = storageHealth.status();
    return {
      mode: config.storage.mode,
      state,
      reason,
      since,
      pendingDeletions: Number(row?.n ?? 0),
    };
  },
};

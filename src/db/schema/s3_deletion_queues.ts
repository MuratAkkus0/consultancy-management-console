import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { timestamps } from "./_shared.js";

export const s3DeletionQueuesTable = pgTable(
  "s3_deletion_queues",
  {
    id: uuid().defaultRandom().primaryKey(),
    objectKey: text("object_key").notNull().unique(),
    // Bucket the object is in. Null = the installation's own bucket.
    bucket: text("bucket"),
    // Why the worker is not trying this row (e.g. storage_unavailable while
    // the firm's access is revoked). Such rows do not count as dead letters.
    blockedReason: text("blocked_reason"),
    attempts: integer("attempts").default(0).notNull(),
    lastError: text("last_error"),
    nextAttemptAt: timestamp("next_attempt_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    ...timestamps,
  },
  // The worker claims due rows with
  // next_attempt_at <= now() AND attempts < MAX_ATTEMPTS.
  (table) => [
    index("s3_deletion_queues_next_attempt_at_attempts_idx").on(
      table.nextAttemptAt,
      table.attempts,
    ),
  ],
);

import { gte } from "drizzle-orm";
import type { Database } from "../../db/db.js";
import { s3DeletionQueuesTable } from "../../db/schema/s3_deletion_queues.js";
import { MAX_ATTEMPTS } from "./s3_deletion_queue.constants.js";

// Exit codes of the check. systemd treats any non-zero code as a failed unit,
// which triggers its OnFailure= alert. The codes are kept apart so the runbook
// can tell "rows need a human" from "the check itself broke". 1 is left to
// Node itself: an invalid .env (process.exit(1) in config/env.ts) or a crash.
export const EXIT_OK = 0;
export const EXIT_CHECK_FAILED = 2;
export const EXIT_DEAD_LETTERS = 3;

interface CheckLogger {
  info: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
}

// Counts rows the worker will never claim again (attempts >= MAX_ATTEMPTS).
// Rows blocked because the firm's storage is revoked never count here: the
// worker retries them without incrementing `attempts` (AKK-810 A4).
// Only a number leaves the database: no object keys, ids or errors, because
// object keys contain user ids.
export const countS3DeletionDeadLetters = (
  db: Pick<Database, "$count">,
): Promise<number> =>
  db.$count(s3DeletionQueuesTable, gte(s3DeletionQueuesTable.attempts, MAX_ATTEMPTS));

export const runS3DeletionDeadLetterCheck = async ({
  count,
  log,
}: {
  count: () => Promise<number>;
  log: CheckLogger;
}): Promise<number> => {
  let deadLetters: number;
  try {
    deadLetters = await count();
  } catch (err) {
    // The error class and message only: a pg error can quote parameters.
    const reason = err instanceof Error ? err.name : "unknown";
    log.error({ reason }, "s3 deletion dead-letter check could not run");
    return EXIT_CHECK_FAILED;
  }

  if (deadLetters > 0) {
    log.error(
      { deadLetters, maxAttempts: MAX_ATTEMPTS },
      "s3 deletion queue has dead-lettered rows; see docs/runbooks/s3-deletion-queue.md",
    );
    return EXIT_DEAD_LETTERS;
  }

  log.info({ deadLetters }, "s3 deletion queue has no dead-lettered rows");
  return EXIT_OK;
};

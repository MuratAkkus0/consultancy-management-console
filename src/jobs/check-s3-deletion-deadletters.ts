// One-shot dead-letter check for the S3 deletion queue.
//
// Lives under src/ (not scripts/) on purpose: production installs with
// --omit=dev, so there is no tsx on the server and only compiled dist/ code
// can run there. The systemd unit in deploy/s3-deletion-deadletters runs:
//
//   node dist/jobs/check-s3-deletion-deadletters.js
//
// Exit 0: no dead letters. 3: dead letters found. 2: the count query failed.
// 1: Node itself gave up (invalid .env, crash).
// Logs a count only, never object keys. See docs/runbooks/s3-deletion-queue.md.
import { closeDb, db } from "../db/db.js";
import { logger } from "../lib/logger.js";
import {
  countS3DeletionDeadLetters,
  runS3DeletionDeadLetterCheck,
} from "../modules/documents/s3_deletion_deadletter_check.js";

const log = logger.child({ module: "s3-deletion-deadletter-check" });

const exitCode = await runS3DeletionDeadLetterCheck({
  count: () => countS3DeletionDeadLetters(db),
  log,
});

await closeDb().catch(() => undefined);

// exitCode instead of process.exit(): lets pino flush stdout first.
process.exitCode = exitCode;

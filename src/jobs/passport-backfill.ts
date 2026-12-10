// One-shot job (AKK-809): encrypt existing plaintext passport numbers.
//
//   node dist/jobs/passport-backfill.js            # encrypt (idempotent)
//   node dist/jobs/passport-backfill.js --dry-run  # count only
//   node dist/jobs/passport-backfill.js --verify   # decrypt-check every row
//   node dist/jobs/passport-backfill.js --clear-plaintext  # NULL the old column
//       (irreversible; runs --verify first and refuses unless clean)
//
// Run it after the migration that adds passport_number_enc, with
// PASSPORT_ENC_KEY set. Prints counts only. Exit 0 done (--verify: all clean),
// 2 failed or --verify found a problem. 1: Node itself gave up (invalid .env).
// The plaintext column is dropped by a later migration, only after --verify
// is clean in production.
import { closeDb } from "../db/db.js";
import { logger } from "../lib/logger.js";
import {
  backfillPassportNumbers,
  clearVerifiedPlaintext,
  verifyPassportBackfill,
} from "../lib/passport-backfill.js";

const log = logger.child({ module: "passport-backfill" });
const args = process.argv.slice(2);

let exitCode = 0;
try {
  if (args.includes("--clear-plaintext")) {
    const result = await clearVerifiedPlaintext();
    log.info(result, "Passport plaintext cleared");
  } else if (args.includes("--verify")) {
    const result = await verifyPassportBackfill();
    log.info(result, "Passport backfill verification finished");
    if (result.pending || result.mismatched || result.undecryptable) {
      exitCode = 2;
    }
  } else {
    const result = await backfillPassportNumbers({
      dryRun: args.includes("--dry-run"),
    });
    log.info(
      { ...result, dryRun: args.includes("--dry-run") },
      "Passport backfill finished",
    );
  }
} catch (err) {
  log.error({ err }, "Passport backfill failed");
  exitCode = 2;
}

await closeDb().catch(() => undefined);

// exitCode instead of process.exit(): lets pino flush stdout first.
process.exitCode = exitCode;

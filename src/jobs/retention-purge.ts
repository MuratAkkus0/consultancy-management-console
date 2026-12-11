// npm run retention:purge [-- --dry-run]
//
// One retention run by hand (AKK-813). --dry-run counts what would happen and
// changes nothing, not even the report. The same run happens daily in the API
// process. Prints counts only. Exit 0 done, 2 failed or bad arguments.
import { closeDb } from "../db/db.js";
import { logger } from "../lib/logger.js";
import { runRetentionPurge } from "../modules/retention/retention.service.js";

const log = logger.child({ module: "retention-purge-cli" });
const argv = process.argv.slice(2);
const unknown = argv.filter((a) => a !== "--dry-run");

let exitCode = 0;
if (unknown.length) {
  log.error({}, "usage: retention-purge [--dry-run]");
  exitCode = 2;
} else {
  try {
    await runRetentionPurge({ dryRun: argv.includes("--dry-run") });
  } catch (err) {
    log.error(
      { name: err instanceof Error ? err.name : typeof err },
      "retention run failed",
    );
    exitCode = 2;
  }
}
await closeDb().catch(() => undefined);
process.exitCode = exitCode;

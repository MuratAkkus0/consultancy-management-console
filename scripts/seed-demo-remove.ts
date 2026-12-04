// npm run seed:demo:remove [-- --dry-run]
//
// Deletes the demo data created by `npm run seed:demo` and nothing else:
// users with an @demo.akkusstudio.com email and the rows that belong to them.
// If any real row points at a demo user (for example a real student assigned
// to a demo consultant), it deletes NOTHING and lists what it found.
// Files a demo student uploaded during a demo are queued for S3 deletion, the
// same way account deletion handles them. Reference rows the seed may have
// added (countries, document types, languages) are kept.
//
// Env: DEMO_SEED_ALLOW_PRODUCTION must be "true" when NODE_ENV=production.
import { closeDb } from "../src/db/index.js";
import { removeDemo } from "./seed-demo/seed.js";
import { assertRunAllowed } from "./seed-demo/guard.js";

const dryRun = process.argv.includes("--dry-run");

try {
  assertRunAllowed();
  const result = await removeDemo({ dryRun });
  if (!result.demoUsers) {
    console.log("No demo users found. Nothing to do.");
  } else if (result.blocked.length) {
    console.error(
      "Not removing anything: these non-demo rows reference demo users. Resolve them first:",
    );
    console.table(result.blocked);
    process.exitCode = 1;
  } else if (dryRun) {
    console.log(
      `Dry run: ${result.demoUsers} demo users; these demo rows would be deleted:`,
    );
    console.table(result.deleted);
  } else {
    console.log(`Removed ${result.demoUsers} demo users. Deleted rows:`);
    console.table(result.deleted);
    console.log(`S3 objects queued for deletion: ${result.s3KeysQueued}`);
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await closeDb();
}

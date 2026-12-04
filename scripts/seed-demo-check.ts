// npm run seed:demo:check
//
// Read-only. Prints demo row counts, then checks that every foreign key in
// the database resolves and that the demo data follows the app's rules (one
// active consultant per student, meetings only with the own consultant, no
// overlapping appointments, ...). Exit code 1 if anything is wrong.
import { closeDb } from "../src/db/index.js";
import { checkIntegrity, demoCounts } from "./seed-demo/seed.js";

try {
  console.log("Demo rows per table:");
  console.table(await demoCounts());

  const { fkResults, ruleResults, problems } = await checkIntegrity();
  console.log(`Foreign keys checked: ${fkResults.length}`);
  console.table(fkResults);
  console.log("Demo data rules:");
  console.table(ruleResults);

  if (problems.length) {
    console.error("Integrity check FAILED:");
    console.table(problems);
    process.exitCode = 1;
  } else {
    console.log("Integrity check passed.");
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await closeDb();
}

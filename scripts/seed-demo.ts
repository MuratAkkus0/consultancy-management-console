// npm run seed:demo
//
// Fills the database with fictional demo data (AKK-457): 5 consultants, 30
// students in different stages, assignments, courses with enrolments,
// applications, appointments, conversations, payments and required
// documents. Insert-only and idempotent: a second run adds nothing and no
// existing row is ever changed. Undo with `npm run seed:demo:remove`.
//
// Env:
//   DEMO_SEED_PASSWORD             password every demo user signs in with (min 8)
//   DEMO_SEED_ALLOW_PRODUCTION     must be "true" when NODE_ENV=production
//
// The password is never printed; demo logins are <first>.<last>@demo.akkusstudio.com.
import { closeDb } from "../src/db/index.js";
import { checkIntegrity, demoCounts, seedDemo } from "./seed-demo/seed.js";
import { assertRunAllowed } from "./seed-demo/guard.js";

try {
  assertRunAllowed();
  const password = process.env.DEMO_SEED_PASSWORD;
  if (!password) {
    throw new Error("DEMO_SEED_PASSWORD is not set");
  }

  const counts = await seedDemo({ password });
  console.log("Seed result (inserted / already present):");
  console.table(counts);

  console.log("Demo rows now in the database:");
  console.table(await demoCounts());

  const { problems } = await checkIntegrity();
  if (problems.length) {
    console.error("Integrity check FAILED:");
    console.table(problems);
    process.exitCode = 1;
  } else {
    console.log(
      "Integrity check passed (all foreign keys resolve, demo rules hold).",
    );
  }
} catch (err) {
  console.error(err instanceof Error ? err.message : err);
  process.exitCode = 1;
} finally {
  await closeDb();
}

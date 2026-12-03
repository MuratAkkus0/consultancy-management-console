// One-shot release migration: applies every pending drizzle migration,
// from 0000 on an empty database. deploy/remote-release.sh runs it before the
// new release goes live:
//
//   node dist/jobs/migrate.js
//
// Lives under src/ (not scripts/) for the same reason as the dead-letter check:
// production installs with --omit=dev, so there is no tsx on the server.
// The SQL files ship in the release bundle under src/db/migrations, two levels
// up from both src/jobs/ and dist/jobs/.
//
// Exit 0: up to date. 4: refused (tables but no drizzle journal). 2: failed.
// 1: Node itself gave up (invalid .env, crash). See docs/runbooks/vps-deploy.md.
import { fileURLToPath } from "node:url";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { closeDb, db } from "../db/db.js";
import {
  countAppliedMigrations,
  type Executor,
  inspectDatabase,
  readJournalEntryCount,
  runReleaseMigrations,
} from "../db/release_migrate.js";
import { logger } from "../lib/logger.js";

const log = logger.child({ module: "release-migrate" });
const migrationsFolder = fileURLToPath(
  new URL("../../src/db/migrations/", import.meta.url),
);
const executor = db as unknown as Executor;

const exitCode = await runReleaseMigrations({
  inspect: () => inspectDatabase(executor),
  migrate: () => migrate(db, { migrationsFolder }),
  applied: () => countAppliedMigrations(executor),
  expected: () => readJournalEntryCount(migrationsFolder),
  log,
});

await closeDb().catch(() => undefined);

// exitCode instead of process.exit(): lets pino flush stdout first.
process.exitCode = exitCode;

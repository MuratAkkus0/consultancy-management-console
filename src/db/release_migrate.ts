// Release-time migration run, used by deploy/remote-release.sh through
// dist/jobs/migrate.js. The logic lives here, apart from the job, so it can be
// tested without a database.
//
// Safety rule (AKK-221): a database that already holds tables but has no
// drizzle journal was set up some other way (db:push, a restore into the wrong
// database, another app). Running migration 0000 against it would either fail
// halfway or, worse, partly succeed. The run refuses instead and leaves the
// database untouched.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { sql, type SQL } from "drizzle-orm";

// Exit codes. Non-zero fails the deploy before the release goes live.
// 1 is left to Node itself: an invalid .env (config/env.ts) or a crash.
export const EXIT_OK = 0;
export const EXIT_FAILED = 2;
export const EXIT_REFUSED = 4;

// drizzle-orm's defaults; scripts/migrate.ts and drizzle.config.ts use them too.
export const MIGRATIONS_SCHEMA = "drizzle";
export const MIGRATIONS_TABLE = "__drizzle_migrations";

export interface Executor {
  execute: (query: SQL) => Promise<{ rows: Record<string, unknown>[] }>;
}

export interface DatabaseState {
  // Tables outside the system schemas and the drizzle schema.
  userTables: number;
  // Whether drizzle.__drizzle_migrations exists.
  hasJournal: boolean;
}

interface MigrateLogger {
  info: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
}

export const inspectDatabase = async (db: Executor): Promise<DatabaseState> => {
  const { rows } = await db.execute(sql`
    select
      (select count(*)::int
         from pg_catalog.pg_tables
        where schemaname not in ('pg_catalog', 'information_schema', ${MIGRATIONS_SCHEMA})
      ) as user_tables,
      to_regclass(${`${MIGRATIONS_SCHEMA}.${MIGRATIONS_TABLE}`}) is not null as has_journal
  `);
  const row = rows[0] ?? {};
  return {
    userTables: Number(row.user_tables ?? 0),
    hasJournal: row.has_journal === true,
  };
};

// Only valid once the journal table exists, i.e. after a migrate() call.
export const countAppliedMigrations = async (db: Executor): Promise<number> => {
  const { rows } = await db.execute(
    sql`select count(*)::int as applied from ${sql.identifier(MIGRATIONS_SCHEMA)}.${sql.identifier(MIGRATIONS_TABLE)}`,
  );
  return Number(rows[0]?.applied ?? 0);
};

// Number of migrations shipped with the release, from drizzle-kit's journal.
export const readJournalEntryCount = (migrationsFolder: string): number => {
  const journal = JSON.parse(
    readFileSync(join(migrationsFolder, "meta", "_journal.json"), "utf8"),
  ) as { entries?: unknown[] };
  if (!Array.isArray(journal.entries)) {
    throw new Error("meta/_journal.json has no entries array");
  }
  return journal.entries.length;
};

// The error class only: a pg error message can quote row data or parameters.
const reasonOf = (err: unknown) => (err instanceof Error ? err.name : "unknown");

export const runReleaseMigrations = async ({
  inspect,
  migrate,
  applied,
  expected,
  log,
}: {
  inspect: () => Promise<DatabaseState>;
  migrate: () => Promise<void>;
  applied: () => Promise<number>;
  expected: () => number;
  log: MigrateLogger;
}): Promise<number> => {
  let state: DatabaseState;
  let shipped: number;
  try {
    shipped = expected();
    state = await inspect();
  } catch (err) {
    log.error({ reason: reasonOf(err) }, "migration pre-check could not run");
    return EXIT_FAILED;
  }

  if (state.userTables > 0 && !state.hasJournal) {
    log.error(
      { userTables: state.userTables },
      "database has tables but no drizzle migrations table; refusing to migrate. See docs/runbooks/vps-deploy.md",
    );
    return EXIT_REFUSED;
  }

  try {
    // drizzle applies every pending migration in one transaction and skips
    // the ones already recorded, so a re-run is a no-op.
    await migrate();
    const count = await applied();
    if (count < shipped) {
      log.error(
        { applied: count, shipped },
        "fewer migrations recorded than the release ships",
      );
      return EXIT_FAILED;
    }
    log.info(
      { applied: count, shipped, freshDatabase: !state.hasJournal },
      "database migrations are up to date",
    );
    return EXIT_OK;
  } catch (err) {
    log.error({ reason: reasonOf(err) }, "database migration failed");
    return EXIT_FAILED;
  }
};

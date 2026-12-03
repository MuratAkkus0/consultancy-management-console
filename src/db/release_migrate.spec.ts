import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  countAppliedMigrations,
  EXIT_FAILED,
  EXIT_OK,
  EXIT_REFUSED,
  inspectDatabase,
  readJournalEntryCount,
  runReleaseMigrations,
} from "./release_migrate.js";

const dialect = new PgDialect();
const executor = (rows: Record<string, unknown>[]) => {
  const queries: { sql: string; params: unknown[] }[] = [];
  return {
    queries,
    execute: vi.fn((query: SQL) => {
      queries.push(dialect.sqlToQuery(query));
      return Promise.resolve({ rows });
    }),
  };
};

const makeLog = () => ({ info: vi.fn(), error: vi.fn() });

const run = (
  overrides: Partial<Parameters<typeof runReleaseMigrations>[0]> = {},
) => {
  const log = makeLog();
  const migrate = vi.fn(() => Promise.resolve());
  const args = {
    inspect: () => Promise.resolve({ userTables: 0, hasJournal: false }),
    migrate,
    applied: () => Promise.resolve(24),
    expected: () => 24,
    log,
    ...overrides,
  };
  return { log, migrate: args.migrate, result: runReleaseMigrations(args) };
};

describe("inspectDatabase", () => {
  it("counts user tables outside the drizzle schema and checks the journal", async () => {
    const db = executor([{ user_tables: 7, has_journal: true }]);

    await expect(inspectDatabase(db)).resolves.toEqual({
      userTables: 7,
      hasJournal: true,
    });
    const [query] = db.queries;
    expect(query!.sql).toMatch(/from pg_catalog\.pg_tables/);
    expect(query!.sql).toMatch(/to_regclass\(\$\d\) is not null as has_journal/);
    expect(query!.params).toEqual(["drizzle", "drizzle.__drizzle_migrations"]);
  });

  it("reads an empty database as no tables and no journal", async () => {
    await expect(
      inspectDatabase(executor([{ user_tables: 0, has_journal: false }])),
    ).resolves.toEqual({ userTables: 0, hasJournal: false });
  });

  it("treats a missing row as an empty database", async () => {
    await expect(inspectDatabase(executor([]))).resolves.toEqual({
      userTables: 0,
      hasJournal: false,
    });
  });
});

describe("countAppliedMigrations", () => {
  it("counts rows in drizzle.__drizzle_migrations", async () => {
    const db = executor([{ applied: 24 }]);

    await expect(countAppliedMigrations(db)).resolves.toBe(24);
    expect(db.queries[0]!.sql).toBe(
      'select count(*)::int as applied from "drizzle"."__drizzle_migrations"',
    );
  });

  it("returns 0 for a missing row", async () => {
    await expect(countAppliedMigrations(executor([]))).resolves.toBe(0);
  });
});

describe("readJournalEntryCount", () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  it("counts the entries of the shipped migrations journal", () => {
    const shipped = fileURLToPath(new URL("./migrations/", import.meta.url));
    expect(readJournalEntryCount(shipped)).toBeGreaterThan(20);
  });

  it("throws on a journal without an entries array", () => {
    dir = mkdtempSync(join(tmpdir(), "journal-"));
    mkdirSync(join(dir, "meta"));
    writeFileSync(join(dir, "meta", "_journal.json"), "{}");

    expect(() => readJournalEntryCount(dir!)).toThrow(/no entries array/);
  });
});

describe("runReleaseMigrations", () => {
  it("migrates an empty database from 0000", async () => {
    const { result, migrate, log } = run();

    await expect(result).resolves.toBe(EXIT_OK);
    expect(migrate).toHaveBeenCalledOnce();
    expect(log.info).toHaveBeenCalledWith(
      { applied: 24, shipped: 24, freshDatabase: true },
      expect.any(String),
    );
  });

  it("re-runs on an up-to-date database (idempotent)", async () => {
    const { result, migrate, log } = run({
      inspect: () => Promise.resolve({ userTables: 30, hasJournal: true }),
    });

    await expect(result).resolves.toBe(EXIT_OK);
    expect(migrate).toHaveBeenCalledOnce();
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ freshDatabase: false }),
      expect.any(String),
    );
  });

  it("refuses a database with tables but no drizzle journal and never migrates", async () => {
    const { result, migrate, log } = run({
      inspect: () => Promise.resolve({ userTables: 3, hasJournal: false }),
    });

    await expect(result).resolves.toBe(EXIT_REFUSED);
    expect(migrate).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      { userTables: 3 },
      expect.stringMatching(/refusing/),
    );
  });

  it("fails when the pre-check query fails, without migrating", async () => {
    const { result, migrate, log } = run({
      inspect: () => Promise.reject(new TypeError("connection refused")),
    });

    await expect(result).resolves.toBe(EXIT_FAILED);
    expect(migrate).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      { reason: "TypeError" },
      expect.any(String),
    );
  });

  it("fails when the shipped journal cannot be read", async () => {
    const { result, migrate } = run({
      expected: () => {
        throw new Error("ENOENT");
      },
    });

    await expect(result).resolves.toBe(EXIT_FAILED);
    expect(migrate).not.toHaveBeenCalled();
  });

  it("fails when a migration fails and logs only the error class", async () => {
    const { result, log } = run({
      migrate: () => Promise.reject(new RangeError("value 'secret' out of range")),
    });

    await expect(result).resolves.toBe(EXIT_FAILED);
    expect(JSON.stringify(log.error.mock.calls)).not.toContain("secret");
    expect(log.error).toHaveBeenCalledWith(
      { reason: "RangeError" },
      "database migration failed",
    );
  });

  it("reports a non-Error rejection as unknown", async () => {
    const { result, log } = run({
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors -- the non-Error path is what is under test
      migrate: () => Promise.reject("boom"),
    });

    await expect(result).resolves.toBe(EXIT_FAILED);
    expect(log.error).toHaveBeenCalledWith({ reason: "unknown" }, expect.any(String));
  });

  it("fails when fewer migrations are recorded than shipped", async () => {
    const { result, log } = run({ applied: () => Promise.resolve(22) });

    await expect(result).resolves.toBe(EXIT_FAILED);
    expect(log.error).toHaveBeenCalledWith(
      { applied: 22, shipped: 24 },
      expect.any(String),
    );
  });
});

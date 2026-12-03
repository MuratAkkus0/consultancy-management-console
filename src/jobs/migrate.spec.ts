// The one-shot release migration job: wires the real migrator and DB into
// runReleaseMigrations, closes the pool and reports through process.exitCode.
import { afterEach, describe, expect, it, vi } from "vitest";

const runJob = async ({
  rows,
  migrateImpl = () => Promise.resolve(),
  closeImpl = () => Promise.resolve(),
}: {
  rows: Record<string, unknown>[][];
  migrateImpl?: () => Promise<void>;
  closeImpl?: () => Promise<void>;
}) => {
  vi.resetModules();
  const closeDb = vi.fn(closeImpl);
  const log = { info: vi.fn(), error: vi.fn() };
  const execute = vi.fn(() => Promise.resolve({ rows: rows.shift() ?? [] }));
  const migrate = vi.fn(migrateImpl);
  vi.doMock("../db/db.js", () => ({ db: { execute }, closeDb }));
  vi.doMock("../lib/logger.js", () => ({ logger: { child: () => log } }));
  vi.doMock("drizzle-orm/node-postgres/migrator", () => ({ migrate }));

  await import("./migrate.js");
  return { closeDb, log, migrate, execute };
};

afterEach(() => {
  process.exitCode = undefined;
  vi.doUnmock("../db/db.js");
  vi.doUnmock("../lib/logger.js");
  vi.doUnmock("drizzle-orm/node-postgres/migrator");
});

describe("migrate job", () => {
  it("migrates with the shipped migrations folder and exits 0", async () => {
    const { closeDb, migrate } = await runJob({
      rows: [[{ user_tables: 0, has_journal: false }], [{ applied: 999 }]],
    });

    expect(process.exitCode).toBe(0);
    expect(closeDb).toHaveBeenCalledOnce();
    const [, opts] = migrate.mock.calls[0] as unknown as [
      unknown,
      { migrationsFolder: string },
    ];
    expect(opts.migrationsFolder).toMatch(/src\/db\/migrations\/$/);
  });

  it("exits 4 and never migrates a database without a drizzle journal", async () => {
    const { closeDb, migrate } = await runJob({
      rows: [[{ user_tables: 5, has_journal: false }]],
    });

    expect(process.exitCode).toBe(4);
    expect(migrate).not.toHaveBeenCalled();
    expect(closeDb).toHaveBeenCalledOnce();
  });

  it("keeps the exit code when closing the pool fails", async () => {
    await runJob({
      rows: [[{ user_tables: 0, has_journal: false }]],
      migrateImpl: () => Promise.reject(new Error("syntax error")),
      closeImpl: () => Promise.reject(new Error("pool gone")),
    });

    expect(process.exitCode).toBe(2);
  });
});

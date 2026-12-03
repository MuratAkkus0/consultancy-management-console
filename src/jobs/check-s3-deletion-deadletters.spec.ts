// The one-shot systemd job: runs the dead-letter count against the (fake) DB,
// closes the pool and reports through process.exitCode (never process.exit).
import { afterEach, describe, expect, it, vi } from "vitest";
import type { fakeDb as FakeDb } from "../test/fake-db.js";

const runJob = async (prime: (db: typeof FakeDb) => void) => {
  vi.resetModules();
  const closeDb = vi.fn(() => Promise.resolve());
  const log = { info: vi.fn(), error: vi.fn() };
  const { fakeDb, db } = await import("../test/fake-db.js");
  fakeDb.reset();
  prime(fakeDb);
  vi.doMock("../db/db.js", () => ({ db, closeDb }));
  vi.doMock("../lib/logger.js", () => ({ logger: { child: () => log } }));

  await import("./check-s3-deletion-deadletters.js");
  return { closeDb, log, fakeDb };
};

afterEach(() => {
  process.exitCode = undefined;
  vi.doUnmock("../db/db.js");
  vi.doUnmock("../lib/logger.js");
});

describe("check-s3-deletion-deadletters job", () => {
  it("exits 0 and closes the DB when there are no dead letters", async () => {
    const { closeDb, fakeDb } = await runJob((db) => db.queue(0));

    expect(process.exitCode).toBe(0);
    expect(closeDb).toHaveBeenCalledOnce();
    const [count] = fakeDb.queries;
    expect(count!.sql).toMatch(
      /count\(\*\).*from "s3_deletion_queues".*"attempts" >= \$1/,
    );
  });

  it("exits 3 when dead letters exist", async () => {
    const { closeDb, log } = await runJob((db) => db.queue(4));

    expect(process.exitCode).toBe(3);
    expect(closeDb).toHaveBeenCalledOnce();
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ deadLetters: 4 }),
      expect.any(String),
    );
  });

  it("exits 2 when the count query fails, and still closes the DB", async () => {
    const { closeDb } = await runJob((db) => db.queue(new Error("down")));

    expect(process.exitCode).toBe(2);
    expect(closeDb).toHaveBeenCalledOnce();
  });

  it("ignores a closeDb failure and keeps the check's exit code", async () => {
    vi.resetModules();
    const closeDb = vi.fn(() => Promise.reject(new Error("pool gone")));
    const { fakeDb, db } = await import("../test/fake-db.js");
    fakeDb.reset();
    fakeDb.queue(2);
    vi.doMock("../db/db.js", () => ({ db, closeDb }));
    vi.doMock("../lib/logger.js", () => ({
      logger: { child: () => ({ info: vi.fn(), error: vi.fn() }) },
    }));

    await expect(
      import("./check-s3-deletion-deadletters.js"),
    ).resolves.toBeDefined();
    expect(process.exitCode).toBe(3);
  });
});

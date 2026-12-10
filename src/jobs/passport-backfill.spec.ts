// The backfill job (AKK-809): argv selects the mode, the pool is closed and
// the outcome goes through process.exitCode.
import { afterEach, describe, expect, it, vi } from "vitest";

const runJob = async (
  argv: string[],
  {
    backfill = () => Promise.resolve({ encrypted: 3, skipped: 0 }),
    verify = () =>
      Promise.resolve({
        checked: 3,
        pending: 0,
        mismatched: 0,
        undecryptable: 0,
      }),
  }: {
    backfill?: () => Promise<unknown>;
    verify?: () => Promise<unknown>;
  } = {},
) => {
  vi.resetModules();
  const closeDb = vi.fn(() => Promise.resolve());
  const log = { info: vi.fn(), error: vi.fn() };
  const backfillPassportNumbers = vi.fn(backfill);
  vi.doMock("../db/db.js", () => ({ db: {}, closeDb }));
  vi.doMock("../lib/logger.js", () => ({ logger: { child: () => log } }));
  vi.doMock("../lib/passport-backfill.js", () => ({
    backfillPassportNumbers,
    verifyPassportBackfill: vi.fn(verify),
    clearVerifiedPlaintext: vi.fn(backfill),
  }));
  const saved = process.argv;
  process.argv = ["node", "job", ...argv];
  await import("./passport-backfill.js");
  process.argv = saved;
  return { closeDb, log, backfillPassportNumbers };
};

afterEach(() => {
  process.exitCode = undefined;
  vi.doUnmock("../db/db.js");
  vi.doUnmock("../lib/logger.js");
  vi.doUnmock("../lib/passport-backfill.js");
});

describe("passport-backfill job", () => {
  it("encrypts and exits 0", async () => {
    const { backfillPassportNumbers, closeDb } = await runJob([]);
    expect(backfillPassportNumbers).toHaveBeenCalledWith({ dryRun: false });
    expect(process.exitCode).toBe(0);
    expect(closeDb).toHaveBeenCalled();
  });

  it("--dry-run passes the flag", async () => {
    const { backfillPassportNumbers } = await runJob(["--dry-run"]);
    expect(backfillPassportNumbers).toHaveBeenCalledWith({ dryRun: true });
  });

  it("--verify exits 0 when clean and 2 when something is pending", async () => {
    await runJob(["--verify"]);
    expect(process.exitCode).toBe(0);
    await runJob(["--verify"], {
      verify: () =>
        Promise.resolve({
          checked: 3,
          pending: 1,
          mismatched: 0,
          undecryptable: 0,
        }),
    });
    expect(process.exitCode).toBe(2);
  });

  it("--clear-plaintext runs the clearing step and exits 0", async () => {
    await runJob(["--clear-plaintext"]);
    expect(process.exitCode).toBe(0);
  });

  it("exits 2 when the run fails", async () => {
    const { log } = await runJob([], {
      backfill: () => Promise.reject(new Error("boom")),
    });
    expect(process.exitCode).toBe(2);
    expect(log.error).toHaveBeenCalled();
  });
});

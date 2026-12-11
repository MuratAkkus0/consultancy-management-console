// The manual job: argument handling and exit codes (process.exitCode only).
import { afterEach, describe, expect, it, vi } from "vitest";

const runJob = async (argv: string[], run: () => Promise<unknown>) => {
  vi.resetModules();
  const closeDb = vi.fn(() => Promise.resolve());
  const log = { info: vi.fn(), error: vi.fn() };
  const runRetentionPurge = vi.fn(run);
  vi.doMock("../db/db.js", () => ({ closeDb }));
  vi.doMock("../lib/logger.js", () => ({ logger: { child: () => log } }));
  vi.doMock("../modules/retention/retention.service.js", () => ({
    runRetentionPurge,
  }));
  const saved = process.argv;
  process.argv = ["node", "retention-purge.js", ...argv];
  try {
    await import("./retention-purge.js");
  } finally {
    process.argv = saved;
  }
  return { closeDb, log, runRetentionPurge };
};

afterEach(() => {
  process.exitCode = undefined;
  vi.doUnmock("../db/db.js");
  vi.doUnmock("../lib/logger.js");
  vi.doUnmock("../modules/retention/retention.service.js");
});

describe("retention-purge job", () => {
  it("runs for real by default", async () => {
    const { runRetentionPurge, closeDb } = await runJob([], () =>
      Promise.resolve({}),
    );
    expect(runRetentionPurge).toHaveBeenCalledWith({ dryRun: false });
    expect(process.exitCode).toBe(0);
    expect(closeDb).toHaveBeenCalledOnce();
  });

  it("--dry-run is passed on", async () => {
    const { runRetentionPurge } = await runJob(["--dry-run"], () =>
      Promise.resolve({}),
    );
    expect(runRetentionPurge).toHaveBeenCalledWith({ dryRun: true });
    expect(process.exitCode).toBe(0);
  });

  it("an unknown argument is exit 2 and runs nothing", async () => {
    const { runRetentionPurge } = await runJob(["--apply"], () =>
      Promise.resolve({}),
    );
    expect(runRetentionPurge).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(2);
  });

  it("a failed run is exit 2 and logs the error name only", async () => {
    const { log, closeDb } = await runJob([], () =>
      Promise.reject(new TypeError("secret detail")),
    );
    expect(process.exitCode).toBe(2);
    expect(JSON.stringify(log.error.mock.calls)).not.toContain("secret detail");
    expect(closeDb).toHaveBeenCalledOnce();
  });

  it("a non-Error rejection is exit 2 too", async () => {
    // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
    await runJob([], () => Promise.reject("x"));
    expect(process.exitCode).toBe(2);
  });
});

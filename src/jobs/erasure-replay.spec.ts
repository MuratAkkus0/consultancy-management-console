// The erasure replay job: wires the real ledger functions and DB into
// runErasureReplay, closes the pool and reports through process.exitCode.
import { afterEach, describe, expect, it, vi } from "vitest";

const runJob = async ({
  exitCode,
  argv = ["--apply"],
}: {
  exitCode: number;
  argv?: string[];
}) => {
  vi.resetModules();
  const closeDb = vi.fn(() => Promise.reject(new Error("already closed")));
  const execute = vi.fn(() => Promise.resolve({ rows: [] }));
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const ledger = {
    ensureLedger: vi.fn(() => Promise.resolve()),
    pruneLedger: vi.fn(() => Promise.resolve({ kept: 0, pruned: 0 })),
    readLedger: vi.fn(() => Promise.resolve([])),
    resolveLedgerPath: vi.fn(() => "/x/state/erasure-ledger.jsonl"),
  };
  const replayErasures = vi.fn();
  let deps: Record<string, unknown> = {};
  const runErasureReplay = vi.fn((d: Record<string, unknown>) => {
    deps = d;
    return Promise.resolve(exitCode);
  });
  vi.doMock("../db/db.js", () => ({ db: { execute }, closeDb }));
  vi.doMock("../lib/logger.js", () => ({ logger: { child: () => log } }));
  vi.doMock("../lib/erasure-ledger.js", () => ledger);
  vi.doMock("../lib/erasure-replay.js", () => ({
    replayErasures,
    runErasureReplay,
  }));

  const original = process.argv;
  process.argv = ["node", "erasure-replay.js", ...argv];
  try {
    await import("./erasure-replay.js");
  } finally {
    process.argv = original;
  }
  return { closeDb, execute, ledger, replayErasures, deps, log };
};

afterEach(() => {
  process.exitCode = undefined;
  for (const m of [
    "../db/db.js",
    "../lib/logger.js",
    "../lib/erasure-ledger.js",
    "../lib/erasure-replay.js",
  ]) {
    vi.doUnmock(m);
  }
});

describe("erasure-replay job", () => {
  it("passes the CLI arguments and the real dependencies, then reports the exit code", async () => {
    const { closeDb, execute, ledger, replayErasures, deps, log } =
      await runJob({ exitCode: 3, argv: ["--apply"] });

    expect(process.exitCode).toBe(3);
    // A failing pool close does not change the exit code.
    expect(closeDb).toHaveBeenCalledOnce();
    expect(deps.argv).toEqual(["--apply"]);
    expect(deps.resolvePath).toBe(ledger.resolveLedgerPath);
    expect(deps.ensure).toBe(ledger.ensureLedger);
    expect(deps.read).toBe(ledger.readLedger);
    expect(deps.replay).toBe(replayErasures);
    expect(deps.log).toBe(log);

    await (deps.prune as (p: string) => Promise<unknown>)("/p");
    expect(ledger.pruneLedger).toHaveBeenCalledWith("/p");
    await (deps.ping as () => Promise<unknown>)();
    expect(execute).toHaveBeenCalledOnce();
  });

  it("exits 0 on success", async () => {
    await runJob({ exitCode: 0, argv: [] });
    expect(process.exitCode).toBe(0);
  });
});

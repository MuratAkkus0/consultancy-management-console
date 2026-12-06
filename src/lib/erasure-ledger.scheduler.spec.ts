// Daily ledger prune worker: runs pruneLedger on the configured path and logs
// counts only.
import { afterEach, describe, expect, it, vi } from "vitest";

const load = async (prune: () => Promise<{ kept: number; pruned: number }>) => {
  vi.resetModules();
  const log = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const pruneLedger = vi.fn(prune);
  vi.doMock("./logger.js", () => ({ logger: { child: () => log } }));
  vi.doMock("./erasure-ledger.js", () => ({ pruneLedger }));
  const mod = await import("./erasure-ledger.scheduler.js");
  return { ...mod, log, pruneLedger };
};

afterEach(() => {
  vi.doUnmock("./logger.js");
  vi.doUnmock("./erasure-ledger.js");
});

describe("erasure ledger prune worker", () => {
  it("stop before start is a no-op", async () => {
    const { stopErasureLedgerPrune } = await load(() =>
      Promise.resolve({ kept: 0, pruned: 0 }),
    );
    await expect(stopErasureLedgerPrune()).resolves.toBe(true);
  });

  it("prunes the configured path on start and logs counts only", async () => {
    const {
      startErasureLedgerPrune,
      stopErasureLedgerPrune,
      log,
      pruneLedger,
    } = await load(() => Promise.resolve({ kept: 3, pruned: 2 }));

    startErasureLedgerPrune({ path: "/x/erasure-ledger.jsonl" });
    // Starting twice keeps one worker.
    startErasureLedgerPrune({ path: "/x/erasure-ledger.jsonl", intervalMs: 5 });
    await expect(stopErasureLedgerPrune({ timeoutMs: 1000 })).resolves.toBe(
      true,
    );

    expect(pruneLedger).toHaveBeenCalledWith("/x/erasure-ledger.jsonl");
    expect(pruneLedger).toHaveBeenCalledTimes(1);
    expect(log.info).toHaveBeenCalledWith(
      { kept: 3, pruned: 2 },
      "erasure ledger pruned",
    );
    expect(log.info).toHaveBeenCalledWith(
      { intervalMs: 86_400_000 },
      "erasure ledger prune worker started",
    );
  });

  it("a failed prune is logged, not thrown", async () => {
    const { startErasureLedgerPrune, stopErasureLedgerPrune, log } = await load(
      () => Promise.reject(new Error("erasure ledger line 2 is invalid")),
    );

    startErasureLedgerPrune({ path: "/x/erasure-ledger.jsonl" });
    await stopErasureLedgerPrune();

    expect(log.error).toHaveBeenCalledWith(
      { err: expect.any(Error) },
      "erasure ledger prune run failed",
    );
  });
});

// Daily prune of the erasure ledger (AKK-542): entries older than 30 days are
// dropped (backups are kept 14 days). Runs in the API process so it shares
// the ledger's write lock with appendErasure; the replay job also prunes at
// every start.
import { createIntervalWorker } from "./interval-worker.js";
import { pruneLedger } from "./erasure-ledger.js";
import { logger } from "./logger.js";

const log = logger.child({ module: "erasure-ledger-prune" });

export const createErasureLedgerPrune = (path: string) =>
  createIntervalWorker({
    name: "erasure ledger prune",
    log,
    run: async () => {
      const { kept, pruned } = await pruneLedger(path);
      // Counts only.
      log.info({ kept, pruned }, "erasure ledger pruned");
    },
  });

let worker: ReturnType<typeof createErasureLedgerPrune> | undefined;

export const startErasureLedgerPrune = ({
  path,
  intervalMs = 24 * 60 * 60_000,
}: {
  path: string;
  intervalMs?: number;
}) => {
  worker ??= createErasureLedgerPrune(path);
  worker.start({ intervalMs });
};

export const stopErasureLedgerPrune = async ({
  timeoutMs,
}: { timeoutMs?: number } = {}) =>
  worker ? worker.stop(timeoutMs === undefined ? {} : { timeoutMs }) : true;

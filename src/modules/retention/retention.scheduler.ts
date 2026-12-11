import { createIntervalWorker } from "../../lib/interval-worker.js";
import { logger } from "../../lib/logger.js";
import { runRetentionPurge } from "./retention.service.js";

const worker = createIntervalWorker({
  name: "retention purge",
  log: logger.child({ module: "retention-worker" }),
  run: (signal) => runRetentionPurge({ signal }),
});

export const startRetentionWorker = ({
  intervalMs = 24 * 60 * 60_000,
}: { intervalMs?: number } = {}) => worker.start({ intervalMs });

export const stopRetentionWorker = worker.stop;

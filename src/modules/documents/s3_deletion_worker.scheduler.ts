import { createIntervalWorker } from "../../lib/interval-worker.js";
import { logger } from "../../lib/logger.js";
import { processS3DeletionQueue } from "./s3_deletion_worker.service.js";

const worker = createIntervalWorker({
  name: "s3 deletion",
  log: logger.child({ module: "s3-deletion-worker" }),
  run: processS3DeletionQueue,
});

export const startS3DeletionWorker = ({
  intervalMs = 60_000,
}: { intervalMs?: number } = {}) => worker.start({ intervalMs });

// Stops scheduling new runs and waits for an in-flight run to finish, up to
// timeoutMs. Resolves true when nothing is left running.
export const stopS3DeletionWorker = worker.stop;

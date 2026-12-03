import { createIntervalWorker } from "../../lib/interval-worker.js";
import { logger } from "../../lib/logger.js";
import { cleanupPendingUploads } from "./pending_upload_cleanup.service.js";

const worker = createIntervalWorker({
  name: "pending upload cleanup",
  log: logger.child({ module: "pending-upload-cleanup" }),
  run: () => cleanupPendingUploads(),
});

export const startPendingUploadCleanup = ({
  intervalMs = 15 * 60_000,
}: { intervalMs?: number } = {}) => worker.start({ intervalMs });

// Stops scheduling new runs and waits for an in-flight run to finish, up to
// timeoutMs. Resolves true when nothing is left running.
export const stopPendingUploadCleanup = worker.stop;

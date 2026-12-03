import { logger } from "../../lib/logger.js";
import { processS3DeletionQueue } from "./s3_deletion_worker.service.js";

const log = logger.child({ module: "s3-deletion-worker" });

let timer: NodeJS.Timeout | undefined;
// The in-flight tick, if any. Doubles as the "running" flag: a tick that
// fires while the previous one is still working is skipped, never run in
// parallel.
let running: Promise<void> | undefined;

const tick = (): Promise<void> => {
  if (running) {
    log.debug("previous s3 deletion run still in progress; skipping tick");
    return running;
  }

  running = (async () => {
    try {
      await processS3DeletionQueue();
    } catch (err) {
      // Never let a failed run (DB down, etc.) crash the process; the next
      // tick retries.
      log.error({ err }, "s3 deletion run failed");
    } finally {
      running = undefined;
    }
  })();

  return running;
};

export const startS3DeletionWorker = ({
  intervalMs = 60_000,
}: { intervalMs?: number } = {}) => {
  if (timer) {
    return;
  }

  timer = setInterval(() => {
    void tick();
  }, intervalMs);
  // The worker alone must not keep the process alive.
  timer.unref();

  log.info({ intervalMs }, "s3 deletion worker started");

  // Drain any backlog right away instead of waiting a full interval.
  void tick();
};

// Stops scheduling new runs and waits for an in-flight run to finish, up to
// timeoutMs. Resolves true when nothing is left running.
export const stopS3DeletionWorker = async ({
  timeoutMs = 10_000,
}: { timeoutMs?: number } = {}): Promise<boolean> => {
  if (timer) {
    clearInterval(timer);
    timer = undefined;
  }

  const inFlight = running;
  if (!inFlight) {
    return true;
  }

  let timeout: NodeJS.Timeout | undefined;
  const finished = await Promise.race([
    inFlight.then(() => true),
    new Promise<false>((resolve) => {
      timeout = setTimeout(() => resolve(false), timeoutMs);
    }),
  ]);
  clearTimeout(timeout);

  if (!finished) {
    log.warn({ timeoutMs }, "s3 deletion run still in progress at shutdown");
  }
  return finished;
};

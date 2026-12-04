import type { Logger } from "pino";

// An in-process job that runs `run` once on start and then every intervalMs.
// A tick that fires while the previous run is still working is skipped, never
// run in parallel. stop() stops scheduling, aborts the signal passed to the
// in-flight run and waits (up to timeoutMs) for it, so the caller can close the
// DB pool afterwards. A long run should check the signal between units of work
// and return early once it is aborted.
export const createIntervalWorker = ({
  name,
  log,
  run,
}: {
  // Human-readable, used in log messages ("<name> run failed").
  name: string;
  log: Pick<Logger, "info" | "debug" | "warn" | "error">;
  run: (signal: AbortSignal) => Promise<unknown>;
}) => {
  let timer: NodeJS.Timeout | undefined;
  // The in-flight tick, if any. Doubles as the "running" flag.
  let running: Promise<void> | undefined;
  // Aborted by stop(); a fresh one per run.
  let controller: AbortController | undefined;

  const tick = (): Promise<void> => {
    if (running) {
      log.debug(`previous ${name} run still in progress; skipping tick`);
      return running;
    }

    const runController = new AbortController();
    controller = runController;
    running = (async () => {
      try {
        await run(runController.signal);
      } catch (err) {
        // Never let a failed run (DB down, etc.) crash the process; the next
        // tick retries.
        log.error({ err }, `${name} run failed`);
      } finally {
        running = undefined;
        if (controller === runController) {
          controller = undefined;
        }
      }
    })();

    return running;
  };

  const start = ({ intervalMs }: { intervalMs: number }) => {
    if (timer) {
      return;
    }

    timer = setInterval(() => {
      void tick();
    }, intervalMs);
    // The worker alone must not keep the process alive.
    timer.unref();

    log.info({ intervalMs }, `${name} worker started`);

    // Drain any backlog right away instead of waiting a full interval.
    void tick();
  };

  // Resolves true when nothing is left running.
  const stop = async ({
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

    // Ask the run to return after its current unit of work.
    controller?.abort();

    let timeout: NodeJS.Timeout | undefined;
    const finished = await Promise.race([
      inFlight.then(() => true),
      new Promise<false>((resolve) => {
        timeout = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    clearTimeout(timeout);

    if (!finished) {
      log.warn({ timeoutMs }, `${name} run still in progress at shutdown`);
    }
    return finished;
  };

  return { start, stop };
};

import type { Logger } from "pino";

// Graceful shutdown for the API process, wired up in src/server.ts. Every step
// is injected so the order can be unit tested:
//
//   stop accepting HTTP connections → stop workers (they still need the DB)
//   → close socket.io → wait for in-flight HTTP requests → close Redis
//   → close the DB pool → exit 0
//
// Each step must cope with a process that has not finished starting (SIGTERM
// before listen): nothing to close is not an error. A hanging step is cut off
// by the forced-exit timer; a failing step exits 1.
export interface ShutdownDeps {
  log: Pick<Logger, "info" | "error">;
  // Stops accepting new connections and resolves once in-flight requests are
  // done (or right away when the server never listened). Called first, but
  // only awaited after the socket clients are gone, because open websockets
  // keep the HTTP server from closing.
  stopAccepting: () => Promise<void>;
  // Stops the in-process workers and waits for their in-flight runs.
  stopWorkers: () => Promise<unknown>;
  closeSocket: () => Promise<void>;
  closeRedis: () => Promise<void>;
  closeDb: () => Promise<void>;
  exit: (code: number) => void;
  // Must stay below systemd's TimeoutStopSec (default 90s).
  timeoutMs: number;
}

export const createShutdown = (deps: ShutdownDeps) => {
  const { log, exit } = deps;
  let shuttingDown = false;

  const shutdown = async (signal: NodeJS.Signals) => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    log.info({ signal }, "shutting down");

    // Last resort if a step below hangs (e.g. a stuck DB query).
    setTimeout(() => {
      log.error({ timeoutMs: deps.timeoutMs }, "forced shutdown");
      exit(1);
    }, deps.timeoutMs).unref();

    try {
      const drained = deps.stopAccepting();
      // Awaited below; keep an early rejection from counting as unhandled.
      drained.catch(() => undefined);

      await deps.stopWorkers();
      await deps.closeSocket();
      await drained;
      await deps.closeRedis();
      await deps.closeDb();

      log.info("shutdown complete");
      exit(0);
    } catch (err) {
      log.error({ err }, "shutdown failed");
      exit(1);
    }
  };

  return { shutdown, isShuttingDown: () => shuttingDown };
};

import { app } from "./app.js";
import { env } from "./config/env.js";
import { config } from "./config/config.js";
import http from "node:http";
import { closeRedisClients, closeSocket, initSocket } from "./lib/socket.js";
import { createShutdown } from "./lib/shutdown.js";
import { verifyMailer } from "./lib/email/mailer.js";
import { logger } from "./lib/logger.js";
import { closeDb } from "./db/db.js";
import {
  startS3DeletionWorker,
  stopS3DeletionWorker,
} from "./modules/documents/s3_deletion_worker.scheduler.js";
import {
  startPendingUploadCleanup,
  stopPendingUploadCleanup,
} from "./modules/documents/pending_upload_cleanup.scheduler.js";
import {
  startRetentionWorker,
  stopRetentionWorker,
} from "./modules/retention/retention.scheduler.js";
import { ensureLedger, resolveLedgerPath } from "./lib/erasure-ledger.js";
import {
  startErasureLedgerPrune,
  stopErasureLedgerPrune,
} from "./lib/erasure-ledger.scheduler.js";

// Node would crash on these anyway; logging first puts the cause in the
// journal as JSON next to everything else. systemd restarts the service.
process.on("uncaughtException", (err) => {
  logger.fatal({ err }, "uncaught exception");
  process.exit(1);
});
process.on("unhandledRejection", (reason) => {
  logger.fatal({ err: reason }, "unhandled promise rejection");
  process.exit(1);
});

const PORT = env.APP_PORT;
const HOST = env.APP_LISTEN_HOST;
// Must stay below systemd's TimeoutStopSec (default 90s).
const SHUTDOWN_TIMEOUT_MS = 20_000;
const WORKER_STOP_TIMEOUT_MS = 10_000;

const server = http.createServer(app);

let stopStorageProbe:
  | ((options?: { timeoutMs?: number }) => Promise<boolean>)
  | undefined;

const { shutdown, isShuttingDown } = createShutdown({
  log: logger,
  stopAccepting: () =>
    new Promise<void>((resolve, reject) => {
      server.close((err?: NodeJS.ErrnoException) => {
        // Not listening yet (SIGTERM during startup): nothing to drain.
        if (err && err.code !== "ERR_SERVER_NOT_RUNNING") {
          reject(err);
        } else {
          resolve();
        }
      });
    }),
  // Let in-flight worker runs finish while the DB pool is still open.
  stopWorkers: () =>
    Promise.all([
      stopS3DeletionWorker({ timeoutMs: WORKER_STOP_TIMEOUT_MS }),
      stopPendingUploadCleanup({ timeoutMs: WORKER_STOP_TIMEOUT_MS }),
      stopErasureLedgerPrune({ timeoutMs: WORKER_STOP_TIMEOUT_MS }),
      stopRetentionWorker({ timeoutMs: WORKER_STOP_TIMEOUT_MS }),
      stopStorageProbe?.({ timeoutMs: WORKER_STOP_TIMEOUT_MS }) ?? true,
    ]),
  closeSocket,
  closeRedis: closeRedisClients,
  closeDb,
  exit: (code) => process.exit(code),
  timeoutMs: SHUTDOWN_TIMEOUT_MS,
});

// Registered before startup, so a SIGTERM that arrives while Redis is still
// connecting or before listen completes closes what was opened and exits 0.
process.on("SIGTERM", (signal) => void shutdown(signal));
process.on("SIGINT", (signal) => void shutdown(signal));

const start = async () => {
  // Erasure ledger (AKK-542): required in production (resolveLedgerPath
  // throws), so a missing ERASURE_LEDGER_PATH fails the start here instead of
  // the first erasure. Creates the file (600) if the replay job has not.
  const ledgerPath = resolveLedgerPath();
  if (ledgerPath) {
    await ensureLedger(ledgerPath);
  }

  await initSocket(server);
  if (isShuttingDown()) {
    return;
  }

  // Non-fatal SMTP probe: logs whether email is ready, never blocks startup.
  void verifyMailer();

  server.listen(PORT, HOST, () => {
    logger.info({ host: HOST, port: PORT }, "server listening");
    if (isShuttingDown()) {
      return;
    }

    // Boot self-check plus re-probe of the firm bucket. A failure sets the
    // storage state; it never stops the app (AKK-810).
    // Loaded lazily: the probe pulls in the S3/STS clients, which an
    // installation without a firm bucket never needs.
    if (env.FIRM_S3_BUCKET && !config.isTest) {
      void import("./lib/storage-probe.js").then((probe) => {
        stopStorageProbe = probe.stopStorageProbe;
        probe.startStorageProbe();
      });
    }

    if (config.s3DeletionWorker.enabled) {
      startS3DeletionWorker({ intervalMs: config.s3DeletionWorker.intervalMs });
    }

    if (config.pendingUploadCleanup.enabled) {
      startPendingUploadCleanup({
        intervalMs: config.pendingUploadCleanup.intervalMs,
      });
    }

    // Purges write the erasure ledger, so they need it (always set in
    // production; unset only in development).
    if (config.retention.enabled) {
      startRetentionWorker({ intervalMs: config.retention.intervalMs });
    }

    if (ledgerPath) {
      startErasureLedgerPrune({ path: ledgerPath });
    }
  });
};

start().catch((err: unknown) => {
  // Shutdown destroys the Redis clients initSocket may still be connecting;
  // that rejection is expected and shutdown exits on its own.
  if (isShuttingDown()) {
    return;
  }
  logger.fatal({ err }, "startup failed");
  process.exit(1);
});

export { server };

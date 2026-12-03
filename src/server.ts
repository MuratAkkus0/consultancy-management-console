import { app } from "./app.js";
import { env } from "./config/env.js";
import { config } from "./config/config.js";
import http from "node:http";
import { initSocket } from "./lib/socket.js";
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

const io = await initSocket(server);

// Non-fatal SMTP probe: logs whether email is ready, never blocks startup.
void verifyMailer();

server.listen(PORT, HOST, () => {
  logger.info({ host: HOST, port: PORT }, "server listening");

  if (config.s3DeletionWorker.enabled) {
    startS3DeletionWorker({ intervalMs: config.s3DeletionWorker.intervalMs });
  }

  if (config.pendingUploadCleanup.enabled) {
    startPendingUploadCleanup({
      intervalMs: config.pendingUploadCleanup.intervalMs,
    });
  }
});

let shuttingDown = false;

const shutdown = async (signal: NodeJS.Signals) => {
  if (shuttingDown) {
    return;
  }
  shuttingDown = true;
  logger.info({ signal }, "shutting down");

  // Last resort if a step below hangs (e.g. a stuck DB query).
  setTimeout(() => {
    logger.error({ timeoutMs: SHUTDOWN_TIMEOUT_MS }, "forced shutdown");
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref();

  try {
    // Stop scheduling and let in-flight worker runs finish first, while the
    // DB pool is still open.
    await Promise.all([
      stopS3DeletionWorker({ timeoutMs: WORKER_STOP_TIMEOUT_MS }),
      stopPendingUploadCleanup({ timeoutMs: WORKER_STOP_TIMEOUT_MS }),
    ]);

    // Disconnects socket clients and closes the HTTP server: no new
    // connections, in-flight requests complete.
    await new Promise<void>((resolve, reject) => {
      void io.close((err) => (err ? reject(err) : resolve()));
    });

    await closeDb();
    logger.info("shutdown complete");
    process.exit(0);
  } catch (err) {
    logger.error({ err }, "shutdown failed");
    process.exit(1);
  }
};

process.on("SIGTERM", (signal) => void shutdown(signal));
process.on("SIGINT", (signal) => void shutdown(signal));

export { server };

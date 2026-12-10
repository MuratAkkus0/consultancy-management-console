// One-shot check of the firm storage state (AKK-827). Run by
// consultancy-storage-check.timer:
//
//   node dist/jobs/check-storage.js
//
// Reads GET /health/storage on the local APP_PORT. Exit 0: not revoked.
// 3: revoked. 4: revoked for more than 7 days. 2: the endpoint could not be
// read. 1: Node itself gave up. Non-zero fails the unit, which fires
// consultancy-storage-alert.service. Logs state and reason code only.
import { logger } from "../lib/logger.js";
import { runStorageCheck } from "../lib/storage-check.js";

const log = logger.child({ module: "storage-check" });
const port = Number(process.env.APP_PORT ?? 3001);

process.exitCode = await runStorageCheck({
  fetchHealth: async () => {
    const res = await fetch(`http://127.0.0.1:${port}/health/storage`, {
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) throw new Error(`status ${res.status}`);
    return res.json();
  },
  log,
});

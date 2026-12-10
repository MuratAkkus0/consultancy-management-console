import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { logger } from "./logger.js";
import type { RevokedSinceStore } from "./storage-state.js";

const log = logger.child({ module: "storage-state-store" });

// One small JSON file: {"revokedSince": <epoch ms>} or {"revokedSince": null}.
// No account data. A missing or unreadable file means "not revoked"; a failed
// write is logged (reason code only) and never thrown.
export const createFileRevokedSinceStore = (path: string): RevokedSinceStore => ({
  load: () => {
    try {
      const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
      const value = (parsed as { revokedSince?: unknown } | null)?.revokedSince;
      return typeof value === "number" && Number.isFinite(value) ? value : null;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") {
        log.warn({ reason: "unreadable" }, "storage state file ignored");
      }
      return null;
    }
  },
  save: (revokedSince) => {
    try {
      mkdirSync(dirname(path), { recursive: true });
      const tmp = `${path}.tmp`;
      writeFileSync(tmp, JSON.stringify({ revokedSince }), { mode: 0o600 });
      renameSync(tmp, path);
    } catch {
      log.error({ reason: "write_failed" }, "storage state file not written");
    }
  },
});

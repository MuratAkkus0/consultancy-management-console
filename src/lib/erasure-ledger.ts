// Erasure ledger (AKK-542, fix-plan §2 F7). An append-only JSONL file outside
// the database and outside the dump directory that records every account
// erasure, so erasures made after a backup survive a restore of that backup:
// dist/jobs/erasure-replay.js re-applies them before the backend starts.
//
// One line per erasure, exactly these keys, nothing else:
//   {"v":1,"ts":"<UTC ISO>","userId":"<uuid>","role":"student|consultant|admin","action":"anonymize|purge_documents"}
// "anonymize" is a full account erasure (manual or the retention purge);
// "purge_documents" (AKK-813) is the retention purge of a student's documents
// only, the account stays.
// An erasure made while the firm's storage is revoked (AKK-820) carries one
// extra key, "storage":"deletion_pending": the database rows are gone but the
// document bytes are still queued in s3_deletion_queues. The replay ignores it.
// No name, no e-mail, no free text. The file is mode 600; in production it is
// ~cmp_<inst>/state/erasure-ledger.jsonl (ERASURE_LEDGER_PATH, required there).
//
// Writers in this process (append, prune) are serialised through one lock, so
// a prune never drops a line that is being appended. The replay job runs as
// ExecStartPre, while the backend is stopped.
import { constants } from "node:fs";
import { mkdir, open, readFile, rename } from "node:fs/promises";
import { dirname } from "node:path";
import { env } from "../config/env.js";
import type { UserRole } from "../db/types.js";

export const LEDGER_VERSION = 1;
export const LEDGER_RETENTION_DAYS = 30;
const FILE_MODE = 0o600;
const DIR_MODE = 0o700;

const ROLES = [
  "admin",
  "consultant",
  "student",
] as const satisfies readonly UserRole[];
const KEYS = ["v", "ts", "userId", "role", "action"] as const;
const STORAGE_KEY = "storage";
const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ISO_UTC_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

export const LEDGER_ACTIONS = ["anonymize", "purge_documents"] as const;
export type LedgerAction = (typeof LEDGER_ACTIONS)[number];

export interface ErasureEntry {
  v: typeof LEDGER_VERSION;
  ts: string;
  userId: string;
  role: UserRole;
  action: LedgerAction;
  // Set only when document bytes could not be deleted yet (storage revoked).
  storage?: "deletion_pending";
}

// The message carries the line number only, never the line: a corrupt line
// may hold anything, and this error ends up in the journal.
export class LedgerCorruptError extends Error {
  constructor(readonly lineNumber: number) {
    super(`erasure ledger line ${lineNumber} is invalid`);
    this.name = "LedgerCorruptError";
  }
}

// Production must name the file; elsewhere an unset path disables the ledger
// (local development, unit tests).
export class LedgerPathMissingError extends Error {
  constructor() {
    super("ERASURE_LEDGER_PATH is required when NODE_ENV=production");
    this.name = "LedgerPathMissingError";
  }
}

export const resolveLedgerPath = (): string | undefined => {
  if (env.ERASURE_LEDGER_PATH) {
    return env.ERASURE_LEDGER_PATH;
  }
  if (env.NODE_ENV === "production") {
    throw new LedgerPathMissingError();
  }
  return undefined;
};

// Fixed key order, so every line looks the same.
export const serializeEntry = (entry: ErasureEntry): string =>
  JSON.stringify({
    v: entry.v,
    ts: entry.ts,
    userId: entry.userId,
    role: entry.role,
    action: entry.action,
    ...(entry.storage ? { storage: entry.storage } : {}),
  });

const isEntry = (value: unknown): value is ErasureEntry => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const keys = Object.keys(value);
  const hasStorage = keys.includes(STORAGE_KEY);
  if (
    keys.length !== KEYS.length + (hasStorage ? 1 : 0) ||
    !KEYS.every((k) => keys.includes(k))
  ) {
    return false;
  }
  const e = value as Record<string, unknown>;
  if (hasStorage && e[STORAGE_KEY] !== "deletion_pending") {
    return false;
  }
  return (
    e.v === LEDGER_VERSION &&
    typeof e.ts === "string" &&
    ISO_UTC_RE.test(e.ts) &&
    !Number.isNaN(Date.parse(e.ts)) &&
    typeof e.userId === "string" &&
    UUID_RE.test(e.userId) &&
    typeof e.role === "string" &&
    (ROLES as readonly string[]).includes(e.role) &&
    typeof e.action === "string" &&
    (LEDGER_ACTIONS as readonly string[]).includes(e.action)
  );
};

// Every line must be a complete entry and end with "\n". An empty file is an
// empty ledger. Anything else (a torn last line, a blank line, an extra key)
// throws, so the caller fails closed instead of skipping an erasure.
export const parseLedger = (text: string): ErasureEntry[] => {
  if (text === "") {
    return [];
  }
  const lines = text.split("\n");
  // A well-formed file ends with "\n", which leaves one empty last element.
  if (lines.at(-1) !== "") {
    throw new LedgerCorruptError(lines.length);
  }
  lines.pop();
  return lines.map((line, index) => {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      throw new LedgerCorruptError(index + 1);
    }
    if (!isEntry(value)) {
      throw new LedgerCorruptError(index + 1);
    }
    return value;
  });
};

const isMissing = (err: unknown) =>
  typeof err === "object" &&
  err !== null &&
  "code" in err &&
  err.code === "ENOENT";

// A missing file is an empty ledger.
export const readLedger = async (path: string): Promise<ErasureEntry[]> => {
  try {
    return parseLedger(await readFile(path, "utf8"));
  } catch (err) {
    if (isMissing(err)) {
      return [];
    }
    throw err;
  }
};

const fsyncDir = async (dir: string) => {
  const handle = await open(dir, constants.O_RDONLY);
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
};

// One writer at a time within this process.
let lock: Promise<unknown> = Promise.resolve();
const withLock = <T>(fn: () => Promise<T>): Promise<T> => {
  const run = lock.then(fn, fn);
  lock = run.catch(() => undefined);
  return run;
};

// Creates the directory (700) and the file (600) if they are missing and
// resets the file mode to 600 if someone widened it. Idempotent.
export const ensureLedger = (path: string): Promise<void> =>
  withLock(async () => {
    const dir = dirname(path);
    const created = await mkdir(dir, { recursive: true, mode: DIR_MODE });
    const handle = await open(
      path,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT,
      FILE_MODE,
    );
    try {
      if (((await handle.stat()).mode & 0o777) !== FILE_MODE) {
        await handle.chmod(FILE_MODE);
      }
      await handle.sync();
    } finally {
      await handle.close();
    }
    if (created) {
      await fsyncDir(dir);
    }
  });

// Appends one line and fsyncs it before returning. Throws on any failure; the
// caller runs this inside the erasure transaction, so a throw rolls it back.
// Returns false when the ledger is disabled (no path outside production).
export const appendErasure = (
  {
    userId,
    role,
    action = "anonymize",
    storageDeletionPending = false,
  }: {
    userId: string;
    role: UserRole;
    action?: LedgerAction;
    storageDeletionPending?: boolean;
  },
  {
    path = resolveLedgerPath(),
    now = new Date(),
  }: { path?: string | undefined; now?: Date } = {},
): Promise<boolean> => {
  if (!path) {
    return Promise.resolve(false);
  }
  const entry: ErasureEntry = {
    v: LEDGER_VERSION,
    ts: now.toISOString(),
    userId,
    role,
    action,
    ...(storageDeletionPending ? { storage: "deletion_pending" as const } : {}),
  };
  if (!isEntry(entry)) {
    // Never write a line the replay would reject.
    return Promise.reject(
      new Error("refusing to write an invalid ledger entry"),
    );
  }
  return withLock(async () => {
    // The directory must exist (ensureLedger at start-up); a missing one is a
    // failure, not something to paper over here.
    const handle = await open(
      path,
      constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT,
      FILE_MODE,
    );
    try {
      await handle.write(`${serializeEntry(entry)}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
    return true;
  });
};

// Drops entries older than maxAgeDays (backups are kept 14 days, so 30 leaves
// a margin). Rewrites atomically: temp file (600) + fsync + rename + fsync of
// the directory. A corrupt line throws and nothing is dropped.
export const pruneLedger = (
  path: string,
  {
    now = new Date(),
    maxAgeDays = LEDGER_RETENTION_DAYS,
  }: { now?: Date; maxAgeDays?: number } = {},
): Promise<{ kept: number; pruned: number }> =>
  withLock(async () => {
    const entries = await readLedger(path);
    const cutoff = now.getTime() - maxAgeDays * 24 * 60 * 60 * 1000;
    const kept = entries.filter((e) => Date.parse(e.ts) >= cutoff);
    const pruned = entries.length - kept.length;
    if (pruned === 0) {
      return { kept: kept.length, pruned };
    }
    const tmp = `${path}.prune-tmp`;
    const handle = await open(
      tmp,
      constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC,
      FILE_MODE,
    );
    try {
      await handle.chmod(FILE_MODE);
      await handle.write(kept.map((e) => `${serializeEntry(e)}\n`).join(""));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(tmp, path);
    await fsyncDir(dirname(path));
    return { kept: kept.length, pruned };
  });

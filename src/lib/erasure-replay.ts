// Re-applies the erasure ledger to the database (AKK-542, fix-plan §2 F7).
// After a backup restore the database may again hold accounts that were
// erased after the dump was taken; this runs every logged erasure once more.
//
// Idempotent: a user that is not in the database, or is already erased, is a
// skip. An erasure re-run here also re-queues the user's restored document
// keys in s3_deletion_queues (anonymizeUserInTx does that), and writes no new
// ledger line. The result holds counts only, never an ID.
import { eq } from "drizzle-orm";
import { db } from "../db/db.js";
import { users } from "../db/index.js";
import { LedgerCorruptError, type ErasureEntry } from "./erasure-ledger.js";
import {
  anonymizeUserInTx,
  purgeStudentDocumentsInTx,
} from "./service-helpers.js";

export interface ReplayResult {
  // Lines in the ledger, and distinct users among them.
  entries: number;
  users: number;
  // Erased by this run (apply) or that would be (dry run).
  applied: number;
  pending: number;
  alreadyErased: number;
  notFound: number;
  // Document-only purges (retention, AKK-813) re-applied or still pending.
  documentPurgesApplied: number;
  documentPurgesPending: number;
  s3KeysQueued: number;
}

export const replayErasures = async (
  entries: readonly ErasureEntry[],
  { apply }: { apply: boolean },
): Promise<ReplayResult> => {
  const result: ReplayResult = {
    entries: entries.length,
    users: 0,
    applied: 0,
    pending: 0,
    alreadyErased: 0,
    notFound: 0,
    documentPurgesApplied: 0,
    documentPurgesPending: 0,
    s3KeysQueued: 0,
  };

  // A user can appear twice (an erasure whose commit failed, then a retry).
  const userIds = [...new Set(entries.map((e) => e.userId))];
  result.users = userIds.length;
  // A user with a full erasure in the ledger gets that; one with only a
  // document purge gets just the document purge (the account stays).
  const fullErasure = new Set(
    entries.filter((e) => e.action === "anonymize").map((e) => e.userId),
  );

  for (const userId of userIds) {
    const row = await db.query.users.findFirst({
      where: eq(users.id, userId),
      columns: { role: true, status: true },
    });

    if (!row) {
      result.notFound++;
      continue;
    }
    if (row.status === "deleted") {
      result.alreadyErased++;
      continue;
    }
    if (!fullErasure.has(userId)) {
      // Document purge only. Idempotent: no rows left means nothing queued.
      if (!apply) {
        result.documentPurgesPending++;
        continue;
      }
      const purged = await db.transaction((tx) =>
        purgeStudentDocumentsInTx(tx, userId),
      );
      result.documentPurgesApplied++;
      result.s3KeysQueued += purged.queuedKeys;
      continue;
    }
    if (!apply) {
      result.pending++;
      continue;
    }

    // The database role, not the ledger's: the UUID identifies the person,
    // and erasing them is the point.
    const erased = await db.transaction((tx) =>
      anonymizeUserInTx(tx, userId, row.role),
    );
    if (erased) {
      result.applied++;
      result.s3KeysQueued += erased.queuedKeys;
    } else {
      // Erased between the read and the transaction.
      result.alreadyErased++;
    }
  }

  return result;
};

// The backend's ExecStartPre may run before Postgres (rootless Docker) is up
// at boot. Retries the check instead of failing the unit straight away.
export const waitFor = async (
  check: () => Promise<unknown>,
  {
    attempts,
    delayMs,
    sleep = (ms: number) =>
      new Promise<void>((resolve) => setTimeout(resolve, ms)),
  }: {
    attempts: number;
    delayMs: number;
    sleep?: (ms: number) => Promise<void>;
  },
): Promise<void> => {
  for (let attempt = 1; ; attempt++) {
    try {
      await check();
      return;
    } catch (err) {
      if (attempt >= attempts) {
        throw err;
      }
      await sleep(delayMs);
    }
  }
};

interface ReplayLog {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
  error: (obj: object, msg: string) => void;
}

// Only the error's class and pg code: a failed query's message carries its
// SQL parameters.
const errorSummary = (err: unknown) => ({
  name: err instanceof Error ? err.name : typeof err,
  code:
    typeof err === "object" && err !== null && "code" in err
      ? String(err.code)
      : undefined,
});

// The replay job (dist/jobs/erasure-replay.js). Exit codes:
//   0 done (or the ledger is disabled outside production);
//   2 bad arguments, or the database or file system failed;
//   3 a ledger line is invalid: the backend must not start (fail closed);
//   4 ERASURE_LEDGER_PATH is unset in production.
// --apply erases; anything else is a dry run that only counts. --apply also
// creates a missing ledger (dir 700, file 600) and prunes old entries.
export const runErasureReplay = async ({
  argv,
  resolvePath,
  ensure,
  prune,
  read,
  ping,
  replay,
  log,
  waitOptions = { attempts: 12, delayMs: 5000 },
}: {
  argv: readonly string[];
  resolvePath: () => string | undefined;
  ensure: (path: string) => Promise<void>;
  prune: (path: string) => Promise<{ kept: number; pruned: number }>;
  read: (path: string) => Promise<ErasureEntry[]>;
  ping: () => Promise<unknown>;
  replay: typeof replayErasures;
  log: ReplayLog;
  waitOptions?: Parameters<typeof waitFor>[1];
}): Promise<number> => {
  const unknown = argv.filter((a) => a !== "--apply" && a !== "--dry-run");
  if (
    unknown.length ||
    (argv.includes("--apply") && argv.includes("--dry-run"))
  ) {
    log.error({}, "usage: erasure-replay [--apply | --dry-run]");
    return 2;
  }
  const apply = argv.includes("--apply");

  let path: string | undefined;
  try {
    path = resolvePath();
  } catch (err) {
    log.error(
      errorSummary(err),
      "ERASURE_LEDGER_PATH is required in production",
    );
    return 4;
  }
  if (!path) {
    log.warn(
      {},
      "erasure ledger disabled (ERASURE_LEDGER_PATH unset); nothing to replay",
    );
    return 0;
  }

  try {
    if (apply) {
      await ensure(path);
      const { pruned } = await prune(path);
      if (pruned) {
        log.info(
          { pruned },
          "erasure ledger: pruned entries older than 30 days",
        );
      }
    }
    const entries = await read(path);
    await waitFor(ping, waitOptions);
    const result = await replay(entries, { apply });
    log.info({ apply, ...result }, "erasure replay done");
    return 0;
  } catch (err) {
    if (err instanceof LedgerCorruptError) {
      // The line number only, never the line.
      log.error(
        { line: err.lineNumber },
        "erasure ledger is corrupt; refusing to start. See docs/runbooks/vps-deploy.md (Real restore)",
      );
      return 3;
    }
    log.error(errorSummary(err), "erasure replay failed");
    return 2;
  }
};

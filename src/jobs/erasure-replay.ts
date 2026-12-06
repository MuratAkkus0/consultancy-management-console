// Post-restore erasure replay (AKK-542, fix-plan §2 F7). The backend unit
// runs it before every start:
//
//   ExecStartPre=node dist/jobs/erasure-replay.js --apply
//
// so erasures logged in the ledger after the restored dump are re-applied
// before the API serves a request. Without --apply it is a dry run that only
// counts. Lives under src/ because production installs with --omit=dev (no
// tsx); scripts/erasure-replay.ts runs the same code in development.
//
// Prints counts only. Exit 0 done, 2 failed, 3 corrupt ledger (the backend
// does not start), 4 ERASURE_LEDGER_PATH unset in production. 1: Node itself
// gave up (invalid .env, crash). See docs/runbooks/vps-deploy.md.
import { sql } from "drizzle-orm";
import { closeDb, db } from "../db/db.js";
import {
  ensureLedger,
  pruneLedger,
  readLedger,
  resolveLedgerPath,
} from "../lib/erasure-ledger.js";
import { replayErasures, runErasureReplay } from "../lib/erasure-replay.js";
import { logger } from "../lib/logger.js";

const exitCode = await runErasureReplay({
  argv: process.argv.slice(2),
  resolvePath: resolveLedgerPath,
  ensure: ensureLedger,
  prune: (path) => pruneLedger(path),
  read: readLedger,
  ping: () => db.execute(sql`select 1`),
  replay: replayErasures,
  log: logger.child({ module: "erasure-replay" }),
});

await closeDb().catch(() => undefined);

// exitCode instead of process.exit(): lets pino flush stdout first.
process.exitCode = exitCode;

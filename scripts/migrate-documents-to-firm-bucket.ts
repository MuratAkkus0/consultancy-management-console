// npm run documents:migrate-to-firm [-- --apply] [--batch-size=50] [--limit=N]
//
// Copies documents from this installation's own bucket into the firm's bucket
// (AKK-810). Dry run by default: it only prints counts. With --apply each
// object is copied, verified by SHA-256 and size, and only then switched
// (documents.bucket) with the old object queued for deletion.
//
// Prerequisites: STORAGE_MODE=firm and the complete FIRM_* settings (the
// broker credentials are separate from the own-bucket credentials). Set
// STORAGE_MODE=firm first so new uploads already go to the firm bucket; rows
// keep their own bucket, so that is safe. Safe to stop and re-run.
// Logs counts and ids only, never file names. Use synthetic data to rehearse.
import { config } from "../src/config/config.js";
import { logger } from "../src/lib/logger.js";
import { storage } from "../src/lib/storage.js";
import { closeDb } from "../src/db/db.js";
import {
  createDbMigrationStore,
  migrateDocuments,
} from "../src/modules/documents/migrate_to_firm_bucket.service.js";

const log = logger.child({ module: "migrate-to-firm-bucket" });

const numberFlag = (name: string): number | undefined => {
  const arg = process.argv.find((a) => a.startsWith(`--${name}=`));
  if (!arg) return undefined;
  const value = Number(arg.split("=")[1]);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`--${name} must be a positive integer`);
  }
  return value;
};

const main = async () => {
  const firmConfig = config.storage.firm;
  if (config.storage.mode !== "firm" || !firmConfig) {
    log.error(
      "STORAGE_MODE=firm and the complete FIRM_* settings are required",
    );
    return 2;
  }

  const apply = process.argv.includes("--apply");
  const own = storage.clientFor(null);
  const firm = storage.clientFor(firmConfig.bucket);

  const controller = new AbortController();
  for (const sig of ["SIGINT", "SIGTERM"] as const) {
    process.once(sig, () => controller.abort());
  }

  const result = await migrateDocuments({
    store: createDbMigrationStore(own.bucket, firm.bucket),
    own,
    firm,
    apply,
    batchSize: numberFlag("batch-size"),
    limit: numberFlag("limit"),
    signal: controller.signal,
    log,
  });
  return Object.keys(result.failed).length > 0 ? 3 : 0;
};

main()
  .then((code) => {
    process.exitCode = code;
  })
  .catch((err: unknown) => {
    log.error({ err }, "document migration crashed");
    process.exitCode = 1;
  })
  .finally(() => closeDb());

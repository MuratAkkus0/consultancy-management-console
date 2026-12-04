// One-shot release seed for the website content (AKK-455):
//
//   node dist/jobs/seed-site-content.js
//
// deploy/remote-release.sh runs it right after the migrations. Insert-only
// (ON CONFLICT DO NOTHING): rows an admin has created or edited are never
// touched, so every deploy can run it. Without it a fresh database has no
// site_pages rows and the public pages answer 404.
//
// Legal pages are not seeded: their fixtures are placeholders, and a
// published placeholder would replace the approved frontend fallback text.
//
// Lives under src/ (not scripts/) because production installs with
// --omit=dev, so there is no tsx on the server. The fixtures ship in the
// release bundle under scripts/seed-data, two levels up from both src/jobs/
// and dist/jobs/.
//
// Exit 0: done (also when nothing was new). 2: failed, nothing written (one
// transaction). 1: Node itself gave up (invalid .env, crash).
import { fileURLToPath } from "node:url";
import { closeDb } from "../db/db.js";
import { logger } from "../lib/logger.js";
import {
  readFixturesFromDir,
  seedSiteContent,
  withoutLegalPages,
} from "../modules/site_content/site_content.seed.js";

const log = logger.child({ module: "release-seed-site-content" });
const fixturesDir = fileURLToPath(
  new URL("../../scripts/seed-data/site-content/", import.meta.url),
);

let exitCode = 0;
try {
  const result = await seedSiteContent(
    withoutLegalPages(readFixturesFromDir(fixturesDir)),
  );
  log.info(result, "Site content seed finished");
} catch (err) {
  log.error({ err }, "Site content seed failed; nothing was written");
  exitCode = 2;
}

await closeDb().catch(() => undefined);

// exitCode instead of process.exit(): lets pino flush stdout first.
process.exitCode = exitCode;

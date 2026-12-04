// npm run seed:site-content
//
// Inserts the website pages and blog categories from
// scripts/seed-data/site-content as published rows. Existing rows (same
// page_key + locale, same category slug) are left untouched, so it is safe to
// re-run after admins have edited content.
//
// Development helper (needs tsx). Production releases run
// dist/jobs/seed-site-content.js instead, which skips the legal pages.
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { closeDb } from "../src/db/index.js";
import {
  readFixturesFromDir,
  seedSiteContent,
} from "../src/modules/site_content/site_content.seed.js";

const DATA_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "seed-data",
  "site-content",
);

try {
  const result = await seedSiteContent(readFixturesFromDir(DATA_DIR));
  console.log(
    `Pages: ${result.pagesInserted} inserted, ${result.pagesSkipped} already present. ` +
      `Categories: ${result.categoriesInserted} inserted, ${result.categoriesSkipped} already present.`,
  );
} finally {
  await closeDb();
}

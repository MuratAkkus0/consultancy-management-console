// npm run seed:site-content
//
// Inserts the website pages and blog categories from
// scripts/seed-data/site-content as published rows. Existing rows (same
// page_key + locale, same category slug) are left untouched, so it is safe to
// re-run after admins have edited content.
import { readdirSync, readFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { closeDb } from "../src/db/index.js";
import { seedSiteContent } from "../src/modules/site_content/site_content.seed.js";

const DATA_DIR = join(
  dirname(fileURLToPath(import.meta.url)),
  "seed-data",
  "site-content",
);

const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(path, "utf8"));

const pagesDir = join(DATA_DIR, "pages");
const pages = Object.fromEntries(
  readdirSync(pagesDir)
    .filter((file) => file.endsWith(".json"))
    .map((file) => [basename(file, ".json"), readJson(join(pagesDir, file))]),
);

try {
  const result = await seedSiteContent({
    pages,
    categories: readJson(join(DATA_DIR, "blog-categories.json")),
  });
  console.log(
    `Pages: ${result.pagesInserted} inserted, ${result.pagesSkipped} already present. ` +
      `Categories: ${result.categoriesInserted} inserted, ${result.categoriesSkipped} already present.`,
  );
} finally {
  await closeDb();
}

// Seeds website content from the versioned fixtures in
// scripts/seed-data/site-content (AKK-322). Insert-only: every row uses
// ON CONFLICT DO NOTHING, so re-running never overwrites an admin's edits.
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import z from "zod";
import { db } from "../../db/db.js";
import {
  blogCategoriesTable,
  CONTENT_LOCALES,
  sitePagesTable,
} from "../../db/index.js";
import type { DbExecutor } from "../../db/types.js";
import { isLegalPageKey } from "./site_content.constants.js";
import {
  localeSchema,
  pageContentSchema,
  pageKeySchema,
  slugSchema,
} from "./site_content.validators.js";

// pages/<pageKey>.json: { "tr": {...}, "en": {...}, "de": {...} }
export const pageFixtureSchema = z.partialRecord(localeSchema, pageContentSchema);

export const categoryFixtureSchema = z.array(
  z.object({
    slug: slugSchema,
    name: z.partialRecord(localeSchema, z.string().min(1)),
  }),
);

export interface SiteContentFixtures {
  pages: Partial<Record<string, unknown>>;
  categories: unknown;
}

export interface SeedResult {
  pagesInserted: number;
  pagesSkipped: number;
  categoriesInserted: number;
  categoriesSkipped: number;
}

const readJson = (path: string): unknown =>
  JSON.parse(readFileSync(path, "utf8"));

/**
 * Reads the fixture layout of scripts/seed-data/site-content:
 * pages/<pageKey>.json and blog-categories.json. Validation happens later in
 * parseFixtures, so a broken file still aborts before any write.
 */
export const readFixturesFromDir = (dir: string): SiteContentFixtures => {
  const pagesDir = join(dir, "pages");
  return {
    pages: Object.fromEntries(
      readdirSync(pagesDir)
        .filter((file) => file.endsWith(".json"))
        .map((file) => [basename(file, ".json"), readJson(join(pagesDir, file))]),
    ),
    categories: readJson(join(dir, "blog-categories.json")),
  };
};

/**
 * Drops the legal pages (impressum, datenschutz, agb). Their fixtures are
 * placeholders; on a real installation the approved texts come from the
 * frontend fallback or from an admin, and a seeded published placeholder
 * would replace them on the public site (AKK-455).
 */
export const withoutLegalPages = (
  fixtures: SiteContentFixtures,
): SiteContentFixtures => ({
  ...fixtures,
  pages: Object.fromEntries(
    Object.entries(fixtures.pages).filter(([key]) => !isLegalPageKey(key)),
  ),
});

// Validates everything first, so a broken fixture aborts before any write.
export const parseFixtures = (fixtures: SiteContentFixtures) => {
  const pages = Object.entries(fixtures.pages).flatMap(([pageKey, raw]) => {
    const key = pageKeySchema.parse(pageKey);
    const byLocale = pageFixtureSchema.parse(raw);
    return CONTENT_LOCALES.flatMap((locale) => {
      const content = byLocale[locale];
      return content ? [{ pageKey: key, locale, content }] : [];
    });
  });
  const categories = categoryFixtureSchema.parse(fixtures.categories);
  return { pages, categories };
};

export const seedSiteContent = async (
  fixtures: SiteContentFixtures,
  executor: DbExecutor = db,
): Promise<SeedResult> => {
  const { pages, categories } = parseFixtures(fixtures);

  return executor.transaction(async (tx) => {
    const insertedPages = pages.length
      ? await tx
          .insert(sitePagesTable)
          .values(pages.map((page) => ({ ...page, status: "published" as const })))
          .onConflictDoNothing({
            target: [sitePagesTable.pageKey, sitePagesTable.locale],
          })
          .returning({ id: sitePagesTable.id })
      : [];

    const insertedCategories = categories.length
      ? await tx
          .insert(blogCategoriesTable)
          .values(categories)
          .onConflictDoNothing({ target: blogCategoriesTable.slug })
          .returning({ id: blogCategoriesTable.id })
      : [];

    return {
      pagesInserted: insertedPages.length,
      pagesSkipped: pages.length - insertedPages.length,
      categoriesInserted: insertedCategories.length,
      categoriesSkipped: categories.length - insertedCategories.length,
    };
  });
};

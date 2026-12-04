// Seed logic (AKK-322): the shipped fixtures are valid and complete, rows are
// inserted as published with ON CONFLICT DO NOTHING (an admin's edits are
// never overwritten), and a broken fixture aborts before any write.
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);

import { fakeDb } from "../../test/fake-db.js";
import {
  parseFixtures,
  readFixturesFromDir,
  seedSiteContent,
  withoutLegalPages,
} from "./site_content.seed.js";
import { SITE_PAGE_KEYS } from "./site_content.constants.js";

const DATA_DIR = join(process.cwd(), "scripts", "seed-data", "site-content");
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));

const loadFixtures = () => ({
  pages: Object.fromEntries(
    readdirSync(join(DATA_DIR, "pages")).map((file) => [
      basename(file, ".json"),
      readJson(join(DATA_DIR, "pages", file)),
    ]),
  ),
  categories: readJson(join(DATA_DIR, "blog-categories.json")),
});

beforeEach(() => fakeDb.reset());

describe("shipped fixtures", () => {
  it("cover every page key in all three locales", () => {
    const { pages, categories } = parseFixtures(loadFixtures());
    expect(pages).toHaveLength(SITE_PAGE_KEYS.length * 3);
    for (const key of SITE_PAGE_KEYS) {
      expect(pages.filter((p) => p.pageKey === key).map((p) => p.locale).sort()).toEqual([
        "de",
        "en",
        "tr",
      ]);
    }
    expect(categories.map((c) => c.slug).sort()).toEqual(["burs", "dil", "egitim", "vize"]);
  });

  it("contain no CMS-era leftovers (old CMS name, placeholder images, mock posts)", () => {
    const raw = JSON.stringify(loadFixtures());
    expect(raw).not.toMatch(/str[a]pi/i); // bracket keeps the literal name out of git grep
    expect(raw).not.toMatch(/picsum/);
    const blogPage = (loadFixtures().pages["blog-page"] as Record<string, { page: object }>).tr!;
    expect(blogPage.page).not.toHaveProperty("posts");
  });
});

describe("seedSiteContent", () => {
  it("inserts pages as published and categories, skipping existing rows", async () => {
    fakeDb.on(/^insert into "site_pages"/, [{ id: "a" }, { id: "b" }]);
    fakeDb.on(/^insert into "blog_categories"/, []);

    const result = await seedSiteContent(loadFixtures());

    const [pages, categories] = fakeDb.writes;
    expect(pages!.sql).toMatch(/on conflict \("page_key","locale"\) do nothing/);
    expect(pages!.sql).not.toMatch(/do update/);
    expect(pages!.params.filter((p) => p === "published")).toHaveLength(
      SITE_PAGE_KEYS.length * 3,
    );
    expect(pages!.params).not.toContain("draft");
    expect(categories!.sql).toMatch(/on conflict \("slug"\) do nothing/);

    expect(result).toEqual({
      pagesInserted: 2,
      pagesSkipped: SITE_PAGE_KEYS.length * 3 - 2,
      categoriesInserted: 0,
      categoriesSkipped: 4,
    });
  });

  it("a re-run against a seeded database writes nothing new", async () => {
    // Every row conflicts: DO NOTHING returns no ids.
    const result = await seedSiteContent(loadFixtures());
    expect(result.pagesInserted).toBe(0);
    expect(result.categoriesInserted).toBe(0);
    for (const write of fakeDb.writes) {
      expect(write.sql).toMatch(/do nothing/);
    }
  });

  it("refuses an unknown page key before writing anything", async () => {
    await expect(
      seedSiteContent({ pages: { landing: { tr: {} } }, categories: [] }),
    ).rejects.toThrow();
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("refuses an invalid category slug before writing anything", async () => {
    await expect(
      seedSiteContent({
        pages: { home: { tr: { hero: {} } } },
        categories: [{ slug: "Bad Slug", name: { tr: "x" } }],
      }),
    ).rejects.toThrow();
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("skips empty sets", async () => {
    const result = await seedSiteContent({ pages: {}, categories: [] });
    expect(result).toEqual({
      pagesInserted: 0,
      pagesSkipped: 0,
      categoriesInserted: 0,
      categoriesSkipped: 0,
    });
    expect(fakeDb.writes).toHaveLength(0);
  });
});

describe("readFixturesFromDir / withoutLegalPages (AKK-455)", () => {
  it("reads the same fixtures as the files on disk", () => {
    expect(readFixturesFromDir(DATA_DIR)).toEqual(loadFixtures());
  });

  it("drops only the legal pages", () => {
    const all = readFixturesFromDir(DATA_DIR);
    const kept = withoutLegalPages(all);
    expect(Object.keys(kept.pages).sort()).toEqual(
      Object.keys(all.pages)
        .filter((key) => !["impressum", "datenschutz", "agb"].includes(key))
        .sort(),
    );
    expect(kept.categories).toBe(all.categories);
  });

  it("a release seed writes every non-legal page in all locales and no legal page", async () => {
    await seedSiteContent(withoutLegalPages(readFixturesFromDir(DATA_DIR)));
    const nonLegal = SITE_PAGE_KEYS.filter((key) => !["impressum", "datenschutz", "agb"].includes(key));
    const [pages] = fakeDb.writes;
    expect(pages!.params.filter((p) => p === "published")).toHaveLength(nonLegal.length * 3);
    for (const legal of ["impressum", "datenschutz", "agb"]) expect(pages!.params).not.toContain(legal);
    expect(pages!.params).toContain("about");
  });
});

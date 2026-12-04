// Integration test against a real Postgres (AKK-322). Skipped unless
// TEST_DATABASE_URL is set; it migrates and TRUNCATES that database, so it
// refuses anything that is not on localhost. S3 is never touched.
//
//   TEST_DATABASE_URL=postgresql://test@localhost:55432/akk_test npm test
import { readdirSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as DbModule from "../../db/index.js";
import type * as SeedModule from "./site_content.seed.js";
import type * as ServiceModule from "./site_content.service.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const isLocal = (url: string) =>
  ["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(url).hostname);

const DATA_DIR = join(process.cwd(), "scripts", "seed-data", "site-content");
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, "utf8"));
const fixtures = () => ({
  pages: Object.fromEntries(
    readdirSync(join(DATA_DIR, "pages")).map((file) => [
      basename(file, ".json"),
      readJson(join(DATA_DIR, "pages", file)),
    ]),
  ),
  categories: readJson(join(DATA_DIR, "blog-categories.json")),
});

describe.skipIf(!TEST_DATABASE_URL)("site content (Postgres)", () => {
  let db: typeof DbModule.db;
  let schema: typeof DbModule;
  let closeDb: () => Promise<void>;
  let seed: typeof SeedModule;
  let service: typeof ServiceModule;

  beforeAll(async () => {
    if (!isLocal(TEST_DATABASE_URL!)) {
      throw new Error("TEST_DATABASE_URL must point at localhost");
    }
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    vi.resetModules();

    schema = await import("../../db/index.js");
    db = schema.db;
    closeDb = schema.closeDb;

    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    await migrate(db, { migrationsFolder: "./src/db/migrations" });

    seed = await import("./site_content.seed.js");
    service = await import("./site_content.service.js");
  }, 60_000);

  afterAll(async () => {
    await closeDb?.();
  });

  beforeEach(async () => {
    await db.execute(
      sql`TRUNCATE site_pages, blog_posts, blog_categories, blog_authors CASCADE`,
    );
  });

  it("seeding twice inserts once and never overwrites an edited page", async () => {
    const first = await seed.seedSiteContent(fixtures());
    expect(first.pagesInserted).toBe(39);
    expect(first.categoriesInserted).toBe(4);

    await db
      .update(schema.sitePagesTable)
      .set({ content: { edited: true }, status: "draft" })
      .where(sql`page_key = 'home' and locale = 'tr'`);

    const second = await seed.seedSiteContent(fixtures());
    expect(second).toEqual({
      pagesInserted: 0,
      pagesSkipped: 39,
      categoriesInserted: 0,
      categoriesSkipped: 4,
    });

    const [home] = await db
      .select()
      .from(schema.sitePagesTable)
      .where(sql`page_key = 'home' and locale = 'tr'`);
    expect(home!.content).toEqual({ edited: true });
    expect(home!.status).toBe("draft");
  });

  it("serves seeded pages publicly and hides a page once unpublished", async () => {
    await seed.seedSiteContent(fixtures());
    const page = await service.publicContentService.getPage("about", "de");
    expect(page.content).toHaveProperty("header");

    await service.siteContentService.setPageStatus("about", "de", "draft", null as never);
    await expect(
      service.publicContentService.getPage("about", "de"),
    ).rejects.toMatchObject({ status: 404 });
  });

  it("a slug is unique per locale, not across locales", async () => {
    const base = { title: "Visa guide", slug: "visa-guide", bodyMarkdown: "x", status: "draft" as const };
    await service.siteContentService.createPost({ ...base, locale: "en" }, null as never);
    await service.siteContentService.createPost({ ...base, locale: "de" }, null as never);

    await expect(
      service.siteContentService.createPost({ ...base, locale: "en" }, null as never),
    ).rejects.toMatchObject({ status: 409 });
  });

  it("drafts never reach the public blog; publishing keeps the first publishedAt", async () => {
    const { id } = await service.siteContentService.createPost(
      { locale: "tr", title: "T", slug: "taslak", bodyMarkdown: "x", status: "draft" },
      null as never,
    );
    await expect(
      service.publicContentService.getPost("taslak", "tr"),
    ).rejects.toMatchObject({ status: 404 });
    expect((await service.publicContentService.listPosts({ locale: "tr", page: 1, limit: 10 })).total).toBe(0);
    expect(await service.publicContentService.sitemap()).toEqual([]);

    const published = await service.siteContentService.setPostStatus(id, "published", null as never);
    const firstPublishedAt = published.publishedAt;
    expect(firstPublishedAt).toBeInstanceOf(Date);

    await service.siteContentService.setPostStatus(id, "draft", null as never);
    const again = await service.siteContentService.setPostStatus(id, "published", null as never);
    expect(again.publishedAt).toEqual(firstPublishedAt);

    const live = await service.publicContentService.getPost("taslak", "tr");
    expect(live.slug).toBe("taslak");
  });
});

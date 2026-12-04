// The release seed job (AKK-455): reads the shipped fixtures, never seeds the
// legal pages, closes the pool and reports through process.exitCode.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { SiteContentFixtures } from "../modules/site_content/site_content.seed.js";

const runJob = async ({
  seedImpl = () =>
    Promise.resolve({ pagesInserted: 1, pagesSkipped: 0, categoriesInserted: 0, categoriesSkipped: 0 }),
  closeImpl = () => Promise.resolve(),
}: {
  seedImpl?: (fixtures: SiteContentFixtures) => Promise<unknown>;
  closeImpl?: () => Promise<void>;
} = {}) => {
  vi.resetModules();
  const closeDb = vi.fn(closeImpl);
  const log = { info: vi.fn(), error: vi.fn() };
  const seedSiteContent = vi.fn(seedImpl);
  vi.doMock("../db/db.js", () => ({ db: {}, closeDb }));
  vi.doMock("../lib/logger.js", () => ({ logger: { child: () => log } }));
  vi.doMock("../modules/site_content/site_content.seed.js", async (importOriginal) => ({
    ...(await importOriginal<object>()),
    seedSiteContent,
  }));

  await import("./seed-site-content.js");
  return { closeDb, log, seedSiteContent };
};

afterEach(() => {
  process.exitCode = undefined;
  vi.doUnmock("../db/db.js");
  vi.doUnmock("../lib/logger.js");
  vi.doUnmock("../modules/site_content/site_content.seed.js");
});

describe("seed-site-content job", () => {
  it("seeds the shipped non-legal pages and categories and exits 0", async () => {
    const { closeDb, seedSiteContent, log } = await runJob();

    expect(process.exitCode).toBe(0);
    expect(closeDb).toHaveBeenCalledOnce();
    expect(log.info).toHaveBeenCalledOnce();
    const [fixtures] = seedSiteContent.mock.calls[0] as unknown as [SiteContentFixtures];
    const keys = Object.keys(fixtures.pages);
    expect(keys).toEqual(expect.arrayContaining(["about", "services", "pricing", "contact", "header", "footer"]));
    for (const legal of ["impressum", "datenschutz", "agb"]) expect(keys).not.toContain(legal);
    expect(Array.isArray(fixtures.categories)).toBe(true);
  });

  it("exits 2 when the seed fails and still closes the pool", async () => {
    const { closeDb, log } = await runJob({
      seedImpl: () => Promise.reject(new Error("connection refused")),
      closeImpl: () => Promise.reject(new Error("pool gone")),
    });

    expect(process.exitCode).toBe(2);
    expect(log.error).toHaveBeenCalledOnce();
    expect(closeDb).toHaveBeenCalledOnce();
  });
});

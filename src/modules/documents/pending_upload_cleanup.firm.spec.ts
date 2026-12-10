// AKK-810 A4: pending rows in the firm's bucket are not cleaned while the
// storage is not "ok"; they are cleaned (and queued with their bucket) once it
// recovers. Own-bucket rows are always cleaned.
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as ConfigModule from "../../config/config.js";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
const log = vi.hoisted(() => ({
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock("../../lib/logger.js", () => ({ logger: { child: () => log } }));

const health = vi.hoisted(() => ({ state: "ok" }));
vi.mock("../../lib/storage.js", () => ({
  URL_TTL_SECONDS: 120,
  storageHealth: { state: () => health.state },
}));
vi.mock("../../config/config.js", async (importOriginal) => {
  const original = await importOriginal<typeof ConfigModule>();
  return {
    config: {
      ...original.config,
      storage: { ...original.config.storage, firm: { bucket: "firm-bucket" } },
    },
  };
});

import { fakeDb } from "../../test/fake-db.js";
import { cleanupPendingUploads } from "./pending_upload_cleanup.service.js";

const SELECT_DOCS = /^select .* from "documents"/i;

describe("cleanupPendingUploads with a firm bucket", () => {
  beforeEach(() => {
    fakeDb.reset();
    health.state = "ok";
  });

  it.each(["degraded", "revoked"])(
    "leaves firm-bucket rows alone while storage is %s",
    async (state) => {
      health.state = state;

      await cleanupPendingUploads({ now: new Date("2026-12-10T12:00:00Z") });

      const [select] = fakeDb.find(SELECT_DOCS);
      expect(select!.sql).toMatch(
        /\("documents"\."bucket" is null or "documents"\."bucket" <> \$\d\)/,
      );
      expect(select!.params).toContain("firm-bucket");
    },
  );

  it("cleans every pending row when storage is ok", async () => {
    await cleanupPendingUploads({ now: new Date("2026-12-10T12:00:00Z") });

    expect(fakeDb.find(SELECT_DOCS)[0]!.sql).not.toMatch(/"documents"\."bucket"/);
  });

  it("queues a firm row's key together with its bucket", async () => {
    fakeDb.once(SELECT_DOCS, [
      { id: "d1", key: "private/students/s/documents/a.pdf", bucket: "firm-bucket" },
      { id: "d2", key: "private/students/s/documents/b.pdf", bucket: null },
    ]);

    await cleanupPendingUploads({ now: new Date("2026-12-10T12:00:00Z") });

    const queue = fakeDb.writes.find((w) => w.sql.startsWith("insert into \"s3_deletion_queues\""));
    expect(queue!.params).toEqual(
      expect.arrayContaining(["private/students/s/documents/a.pdf", "firm-bucket"]),
    );
  });
});

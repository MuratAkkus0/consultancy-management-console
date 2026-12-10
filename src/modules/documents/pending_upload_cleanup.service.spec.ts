// Unit test on the SQL-recording fake DB: checks the statements the cleanup
// builds (filters, locking, batch size, conflict handling) without Postgres.
// Behaviour against a real database is in pending_upload_cleanup.db.spec.ts.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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

import { fakeDb } from "../../test/fake-db.js";
import { URL_TTL_SECONDS } from "../../lib/storage.js";
import { cleanupPendingUploads } from "./pending_upload_cleanup.service.js";

const NOW = new Date("2026-12-03T12:00:00.000Z");

const docRows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `d${i}`, key: `doc/${i}` }));
const invRows = (n: number) =>
  Array.from({ length: n }, (_, i) => ({ id: `i${i}`, key: `inv/${i}` }));

const SELECT_DOCS = /^select .* from "documents"/i;
const SELECT_INVS = /^select .* from "invoices"/i;

describe("cleanupPendingUploads", () => {
  beforeEach(() => {
    fakeDb.reset();
    vi.clearAllMocks();
  });

  afterEach(() => {
    fakeDb.reset();
  });

  it("selects only stale, live, pending rows with a skip-locked batch", async () => {
    await cleanupPendingUploads({ marginSeconds: 600, now: NOW });

    const [docSelect] = fakeDb.find(SELECT_DOCS);
    expect(docSelect!.sql).toMatch(/"documents"\."status" = \$1/);
    expect(docSelect!.sql).toMatch(/"documents"\."deleted_at" is null/);
    expect(docSelect!.sql).toMatch(/"documents"\."created_at" < \$2/);
    expect(docSelect!.sql).toMatch(/limit \$3 for update skip locked$/);
    const cutoff = new Date(NOW.getTime() - (URL_TTL_SECONDS + 600) * 1000);
    expect(docSelect!.params).toEqual(["pending", cutoff.toISOString(), 50]);

    const [invSelect] = fakeDb.find(SELECT_INVS);
    expect(invSelect!.sql).toMatch(/"invoices"\."upload_status" = \$1/);
    expect(invSelect!.sql).toMatch(/"invoices"\."deleted_at" is null/);
    expect(invSelect!.sql).toMatch(/for update skip locked$/);
    expect(invSelect!.params).toEqual(["pending", cutoff.toISOString(), 50]);
  });

  it("writes nothing and logs at debug when nothing is stale", async () => {
    await expect(cleanupPendingUploads({ now: NOW })).resolves.toEqual({
      documents: 0,
      invoices: 0,
    });
    expect(fakeDb.writes).toHaveLength(0);
    expect(log.debug).toHaveBeenCalledWith(
      { documents: 0, invoices: 0 },
      "abandoned pending uploads cleaned up",
    );
    expect(log.info).not.toHaveBeenCalled();
  });

  it("soft-deletes documents, hard-deletes invoices, queues keys without duplicates", async () => {
    fakeDb.once(SELECT_DOCS, docRows(2)).once(SELECT_INVS, invRows(1));

    await expect(cleanupPendingUploads({ now: NOW })).resolves.toEqual({
      documents: 2,
      invoices: 1,
    });

    const [softDelete, docQueue, invDelete, invQueue] = fakeDb.writes;
    expect(softDelete!.sql).toMatch(/^update "documents" set /);
    expect(softDelete!.sql).toMatch(/"deleted_at" = \$\d/);
    expect(softDelete!.sql).toMatch(/where "documents"\."id" in \(\$3, \$4\)$/);
    expect(softDelete!.params.slice(2)).toEqual(["d0", "d1"]);

    expect(docQueue!.sql).toMatch(/^insert into "s3_deletion_queues"/);
    expect(docQueue!.sql).toMatch(/on conflict \("object_key","bucket"\) do nothing$/);
    expect(docQueue!.params).toEqual(
      expect.arrayContaining(["doc/0", "doc/1"]),
    );

    expect(invDelete!.sql).toMatch(
      /^delete from "invoices" where "invoices"\."id" in \(\$1\)$/,
    );
    expect(invDelete!.params).toEqual(["i0"]);
    expect(invQueue!.sql).toMatch(/on conflict \("object_key","bucket"\) do nothing$/);
    expect(invQueue!.params).toEqual(expect.arrayContaining(["inv/0"]));

    // Counts only: never keys or names in the log line.
    expect(log.info).toHaveBeenCalledWith(
      { documents: 2, invoices: 1 },
      "abandoned pending uploads cleaned up",
    );
  });

  it("keeps claiming batches until one comes back short", async () => {
    fakeDb
      .once(SELECT_DOCS, docRows(50))
      .once(SELECT_DOCS, docRows(50))
      .once(SELECT_DOCS, docRows(3));

    await expect(cleanupPendingUploads({ now: NOW })).resolves.toEqual({
      documents: 103,
      invoices: 0,
    });
    // Three document batches; the short one ends the loop, then invoices.
    expect(fakeDb.find(SELECT_DOCS)).toHaveLength(3);
    expect(fakeDb.find(SELECT_INVS)).toHaveLength(1);
  });

  it("propagates a DB failure so the scheduler logs it", async () => {
    fakeDb.once(SELECT_DOCS, new Error("db down"));
    await expect(cleanupPendingUploads({ now: NOW })).rejects.toThrow(
      "db down",
    );
  });
});

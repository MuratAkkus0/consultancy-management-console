// Invoices API: admin-only guards, the upload/confirm flow, number conflicts,
// list filters and the soft-delete scope. The database is the SQL-recording
// fake (src/test/fake-db.ts); S3 is replaced by vi.fn()s.
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as StorageModule from "../../lib/storage.js";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);
vi.mock("../../lib/storage.js", async (importOriginal) => {
  const actual = await importOriginal<typeof StorageModule>();
  return {
    ...actual,
    storage: {
      ...actual.storage,
      getUploadUrl: vi.fn(),
      getDownloadUrl: vi.fn(),
      headObject: vi.fn(),
      deleteObject: vi.fn(),
    },
  };
});

import { fakeDb } from "../../test/fake-db.js";
import { ids, signInAs, signOut } from "../../test/auth-session.js";
import { storage } from "../../lib/storage.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

const getUploadUrl = vi.mocked(storage.getUploadUrl);
const getDownloadUrl = vi.mocked(storage.getDownloadUrl);
const headObject = vi.mocked(storage.headObject);
// What S3 reports for an object matching invoiceRow()'s declaration.
const storedMatching = {
  exists: true as const,
  contentLength: 1000,
  contentType: "application/pdf",
  serverSideEncryption: "AES256",
  etag: '"etag-1"',
};

const BASE = "/api/v1/invoices";
const ID = ids.entity;
const FILE_KEY = "private/invoices/2026/03/secret.pdf";

const invoiceRow = (over: Record<string, unknown> = {}) => ({
  id: ID,
  type: "income",
  title: "Consulting March",
  description: null,
  invoiceNumber: "INV-1",
  amount: "100.00",
  currency: "EUR",
  invoiceDate: "2026-03-15T10:00:00.000Z",
  fileName: "inv.pdf",
  mimeType: "application/pdf",
  sizeBytes: 1000,
  fileKey: FILE_KEY,
  uploadStatus: "uploaded",
  createdById: ids.admin,
  deletedAt: null,
  ...over,
});

const createBody = (over: Record<string, unknown> = {}) => ({
  type: "income",
  title: "Consulting March",
  invoiceNumber: "INV-1",
  amount: 100,
  invoiceDate: "2026-03-15T10:00:00.000Z",
  fileName: "inv.pdf",
  mimeType: "application/pdf",
  sizeBytes: 1000,
  ...over,
});

const uniqueViolation = (constraint: string) =>
  Object.assign(new Error("duplicate key"), { code: "23505", constraint });

beforeEach(() => {
  fakeDb.reset();
  signOut();
  vi.clearAllMocks();
});

const routes = [
  ["post", BASE, createBody()],
  ["post", `${BASE}/${ID}/confirm`, undefined],
  ["get", BASE, undefined],
  ["get", `${BASE}/${ID}`, undefined],
  ["get", `${BASE}/${ID}/download-url`, undefined],
  ["patch", `${BASE}/${ID}`, { title: "x" }],
  ["delete", `${BASE}/${ID}`, undefined],
  [
    "post",
    `${BASE}/${ID}/file`,
    { fileName: "r.pdf", mimeType: "application/pdf", sizeBytes: 1000 },
  ],
  ["post", `${BASE}/${ID}/file/confirm`, { recoveryId: ids.entity }],
] as const;

describe("invoice route guards", () => {
  it.each(routes)(
    "%s %s: 401 without a session",
    async (method, path, body) => {
      const res = await request(server)[method](path).send(body);
      expect(res.status).toBe(401);
      expect(fakeDb.queries).toHaveLength(0);
    },
  );

  it.each(
    routes.flatMap((r) => [
      ["consultant", ...r] as const,
      ["student", ...r] as const,
    ]),
  )("%s: %s %s is admin-only (403)", async (role, method, path, body) => {
    signInAs(role);
    const res = await request(server)[method](path).send(body);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
    expect(fakeDb.writes).toHaveLength(0);
    expect(getUploadUrl).not.toHaveBeenCalled();
    expect(getDownloadUrl).not.toHaveBeenCalled();
  });

  it("403 for an inactive admin", async () => {
    signInAs("admin", { status: "inactive" });
    const res = await request(server).get(BASE);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("403 for an unknown role", async () => {
    signInAs("superuser");
    const res = await request(server).get(BASE);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each([
    ["post", `${BASE}/not-a-uuid/confirm`],
    ["get", `${BASE}/not-a-uuid`],
    ["get", `${BASE}/not-a-uuid/download-url`],
    ["patch", `${BASE}/not-a-uuid`],
    ["delete", `${BASE}/not-a-uuid`],
    ["post", `${BASE}/not-a-uuid/file`],
    ["post", `${BASE}/not-a-uuid/file/confirm`],
  ] as const)("%s %s: 400 on a non-uuid id", async (method, path) => {
    signInAs("admin");
    const res = await request(server)[method](path).send({ title: "x" });
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });
});

describe("POST /api/v1/invoices", () => {
  it("creates a pending invoice and returns the presigned POST without the file key", async () => {
    signInAs("admin");
    getUploadUrl.mockResolvedValue({
      upload: { url: "https://s3.test/bucket", fields: { key: "k" } },
    });
    fakeDb
      .once(/^delete from "invoices"/, [])
      .once(/^insert into "invoices"/, (q: { params: unknown[] }) => [
        invoiceRow({
          uploadStatus: "pending",
          // Echo the generated key so the strip can be asserted.
          fileKey: q.params.find(
            (p) => typeof p === "string" && p.startsWith("private/invoices/"),
          ),
        }),
      ]);

    const res = await request(server).post(BASE).send(createBody());

    expect(res.status).toBe(201);
    expect(res.body.upload).toEqual({
      url: "https://s3.test/bucket",
      fields: { key: "k" },
    });
    expect(res.body.invoice).toMatchObject({
      id: ID,
      uploadStatus: "pending",
    });
    expect(res.body.invoice).not.toHaveProperty("fileKey");

    // Server-generated key in the Berlin year/month folder.
    const [key, mime, max] = getUploadUrl.mock.calls[0]!;
    expect(key).toMatch(/^private\/invoices\/2026\/03\/[0-9a-f-]{36}\.pdf$/);
    expect(mime).toBe("application/pdf");
    expect(max).toBe(10 * 1024 * 1024);

    // The abandoned-upload recycle is scoped to pending, live rows.
    const [recycle] = fakeDb.find(/^delete from "invoices"/);
    expect(recycle!.sql).toMatch(/"deleted_at" is null/);
    expect(recycle!.sql).toMatch(/"created_at" < /);
    expect(recycle!.params).toEqual(
      expect.arrayContaining(["INV-1", "pending"]),
    );

    // createdBy comes from the session; amount normalised; EUR default.
    const [insert] = fakeDb.find(/^insert into "invoices"/);
    expect(insert!.params).toEqual(
      expect.arrayContaining([ids.admin, "100.00", "EUR", key]),
    );
    // Nothing to clean up in S3.
    expect(fakeDb.find(/s3_deletion_queues/)).toHaveLength(0);
  });

  it("queues the S3 object of a recycled abandoned upload for deletion", async () => {
    signInAs("admin");
    getUploadUrl.mockResolvedValue({ upload: { url: "u", fields: {} } });
    fakeDb
      .once(/^delete from "invoices"/, [
        { fileKey: "private/invoices/old.pdf" },
      ])
      .once(/^insert into "invoices"/, [
        invoiceRow({ uploadStatus: "pending" }),
      ]);

    const res = await request(server).post(BASE).send(createBody());

    expect(res.status).toBe(201);
    const [queue] = fakeDb.find(/^insert into "s3_deletion_queues"/);
    expect(queue!.params).toEqual(["private/invoices/old.pdf"]);
  });

  it("an expense without a number skips the recycle step", async () => {
    signInAs("admin");
    getUploadUrl.mockResolvedValue({ upload: { url: "u", fields: {} } });
    fakeDb.once(/^insert into "invoices"/, [
      invoiceRow({ type: "expense", invoiceNumber: null }),
    ]);

    const res = await request(server)
      .post(BASE)
      .send(
        createBody({ type: "expense", invoiceNumber: "  ", currency: "usd" }),
      );

    expect(res.status).toBe(201);
    expect(fakeDb.find(/^delete from "invoices"/)).toHaveLength(0);
    expect(fakeDb.writes).toHaveLength(1);
    expect(fakeDb.writes[0]!.params).toEqual(expect.arrayContaining(["USD"]));
  });

  it("409 'already exists' when the number belongs to an uploaded invoice", async () => {
    signInAs("admin");
    fakeDb
      .once(/^delete from "invoices"/, [])
      .once(
        /^insert into "invoices"/,
        uniqueViolation("invoices_invoice_number_unique"),
      )
      .once(/^select/, { uploadStatus: "uploaded", deletedAt: null });

    const res = await request(server).post(BASE).send(createBody());

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Invoice number "INV-1" already exists.');
    expect(getUploadUrl).not.toHaveBeenCalled();
    const lookup = fakeDb.queries.at(-1)!;
    expect(lookup.params).toEqual(expect.arrayContaining(["INV-1"]));
  });

  it("409 'in progress' when a fresh pending upload holds the number", async () => {
    signInAs("admin");
    fakeDb
      .once(/^delete from "invoices"/, [])
      .once(
        /^insert into "invoices"/,
        uniqueViolation("invoices_invoice_number_unique"),
      )
      .once(/^select/, { uploadStatus: "pending", deletedAt: null });

    const res = await request(server).post(BASE).send(createBody());

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already in progress/);
  });

  it("409 'already exists' when the holder is soft-deleted", async () => {
    signInAs("admin");
    fakeDb
      .once(/^delete from "invoices"/, [])
      .once(
        /^insert into "invoices"/,
        uniqueViolation("invoices_invoice_number_unique"),
      )
      .once(/^select/, { uploadStatus: "pending", deletedAt: new Date() });

    const res = await request(server).post(BASE).send(createBody());

    expect(res.status).toBe(409);
    expect(res.body.error).toMatch(/already exists/);
  });

  it("other insert errors surface as 500", async () => {
    signInAs("admin");
    fakeDb
      .once(/^delete from "invoices"/, [])
      .once(/^insert into "invoices"/, new Error("boom"));

    const res = await request(server).post(BASE).send(createBody());

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Internal server error");
    expect(getUploadUrl).not.toHaveBeenCalled();
  });

  it.each([
    ["income without a number", createBody({ invoiceNumber: undefined })],
    ["income with a blank number", createBody({ invoiceNumber: "   " })],
    ["a non-pdf mime type", createBody({ mimeType: "image/png" })],
    ["an oversize file", createBody({ sizeBytes: 10 * 1024 * 1024 + 1 })],
    ["a negative amount", createBody({ amount: -5 })],
  ])("400 for %s", async (_label, body) => {
    signInAs("admin");
    const res = await request(server).post(BASE).send(body);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
    expect(getUploadUrl).not.toHaveBeenCalled();
  });
});

describe("POST /api/v1/invoices/:id/confirm", () => {
  const path = `${BASE}/${ID}/confirm`;

  it("404 for an unknown or deleted invoice", async () => {
    signInAs("admin");
    const res = await request(server).post(path);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Invoice not found.");
    const [q] = fakeDb.queries;
    expect(q!.params).toEqual([ID, 1]);
    expect(q!.sql).toMatch(/"deleted_at" is null/);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("is idempotent for an already uploaded invoice (no S3 check, no write)", async () => {
    signInAs("admin");
    fakeDb.queue(invoiceRow());

    const res = await request(server).post(path);

    expect(res.status).toBe(200);
    expect(res.body.uploadStatus).toBe("uploaded");
    expect(res.body).not.toHaveProperty("fileKey");
    expect(headObject).not.toHaveBeenCalled();
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("409 when the object is not in storage yet", async () => {
    signInAs("admin");
    fakeDb.queue(invoiceRow({ uploadStatus: "pending" }));
    headObject.mockResolvedValue({ exists: false });

    const res = await request(server).post(path);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("The file has not been uploaded yet.");
    expect(headObject).toHaveBeenCalledWith(FILE_KEY);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("marks a pending upload as uploaded once the object exists", async () => {
    signInAs("admin");
    fakeDb.queue(invoiceRow({ uploadStatus: "pending" }), [invoiceRow()]);
    headObject.mockResolvedValue(storedMatching);

    const res = await request(server).post(path);

    expect(res.status).toBe(200);
    expect(res.body.uploadStatus).toBe("uploaded");
    expect(res.body).not.toHaveProperty("fileKey");
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "invoices"/);
    expect(update!.sql).toMatch(/"deleted_at" is null/);
    // Only a still-pending row flips.
    expect(update!.sql).toMatch(/"upload_status" = \$\d+\)/);
    expect(update!.params).toEqual([
      "uploaded",
      '"etag-1"', // stored_etag pins the verified bytes
      expect.any(String), // updated_at
      ID,
      "pending",
    ]);
  });

  it("returns uploaded when a concurrent confirm won the race", async () => {
    signInAs("admin");
    // Read (pending), UPDATE matches 0 rows, re-read finds it uploaded.
    fakeDb.queue(
      invoiceRow({ uploadStatus: "pending" }),
      [],
      invoiceRow({ uploadStatus: "uploaded" }),
    );
    headObject.mockResolvedValue(storedMatching);

    const res = await request(server).post(path);

    expect(res.status).toBe(200);
    expect(res.body.uploadStatus).toBe("uploaded");
    expect(res.body).not.toHaveProperty("fileKey");
  });
});

describe("GET /api/v1/invoices", () => {
  const answerList = (data: unknown[], total: number, summary: unknown[]) =>
    fakeDb
      .on(/count\(\*\)/, total)
      .on(/group by/, summary)
      .on((q) => q.kind === "relational", data);

  it("lists uploaded, live invoices with totals and pagination", async () => {
    signInAs("admin");
    const { fileKey: _k, ...row } = invoiceRow();
    const summary = [
      { currency: "EUR", incomeTotal: "100.00", expenseTotal: "0.00" },
    ];
    answerList([row], 11, summary);

    const res = await request(server).get(`${BASE}?page=3&limit=5`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [row],
      pagination: { page: 3, limit: 5, total: 11 },
      summary,
    });
    const list = fakeDb.queries.find((q) => q.kind === "relational")!;
    // fileKey is never selected.
    expect(list.sql).not.toMatch(/"file_key"/);
    expect(list.sql).toMatch(/"deleted_at" is null/);
    expect(list.params).toEqual(["uploaded", 5, 10]);
    const [count] = fakeDb.find(/count\(\*\)/);
    expect(count!.params).toEqual(["uploaded"]);
  });

  it("filters by type and by a Berlin calendar year", async () => {
    signInAs("admin");
    answerList([], 0, []);

    const res = await request(server).get(`${BASE}?year=2026&type=expense`);

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([]);
    for (const q of fakeDb.queries) {
      expect(q.sql).toMatch(/make_timestamp/);
      expect(q.params).toEqual(
        expect.arrayContaining(["expense", 2026, 1, 2027, "Europe/Berlin"]),
      );
    }
  });

  it("December rolls the upper bound into January of the next year", async () => {
    signInAs("admin");
    answerList([], 0, []);

    const res = await request(server).get(`${BASE}?year=2026&month=12`);

    expect(res.status).toBe(200);
    const [count] = fakeDb.find(/count\(\*\)/);
    expect(count!.params).toEqual([
      "uploaded",
      2026,
      12,
      "Europe/Berlin",
      2027,
      1,
      "Europe/Berlin",
    ]);
  });

  it.each([
    ["month without year", "month=3"],
    ["an out-of-range month", "year=2026&month=13"],
    ["an unknown type", "type=refund"],
    ["a limit over 100", "limit=101"],
  ])("400 for %s", async (_label, qs) => {
    signInAs("admin");
    const res = await request(server).get(`${BASE}?${qs}`);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });
});

describe("GET /api/v1/invoices/:id", () => {
  it("returns a live invoice without its file key column", async () => {
    signInAs("admin");
    const { fileKey: _k, ...row } = invoiceRow();
    fakeDb.queue(row);

    const res = await request(server).get(`${BASE}/${ID}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(row);
    const [q] = fakeDb.queries;
    expect(q!.sql).not.toMatch(/"file_key"/);
    expect(q!.sql).toMatch(/"deleted_at" is null/);
    expect(q!.params).toEqual([ID, 1]);
  });

  it("404 for an unknown or deleted invoice", async () => {
    signInAs("admin");
    const res = await request(server).get(`${BASE}/${ID}`);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Invoice not found.");
  });
});

describe("GET /api/v1/invoices/:id/download-url", () => {
  const path = `${BASE}/${ID}/download-url`;

  it("returns a presigned URL for an uploaded invoice", async () => {
    signInAs("admin");
    fakeDb.queue(invoiceRow());
    getDownloadUrl.mockResolvedValue("https://s3.test/signed");

    const res = await request(server).get(path);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ url: "https://s3.test/signed" });
    expect(getDownloadUrl).toHaveBeenCalledWith(FILE_KEY, "inv.pdf");
    expect(fakeDb.queries[0]!.sql).toMatch(/"deleted_at" is null/);
  });

  it("404 for a pending (not yet uploaded) invoice", async () => {
    signInAs("admin");
    fakeDb.queue(invoiceRow({ uploadStatus: "pending" }));

    const res = await request(server).get(path);

    expect(res.status).toBe(404);
    expect(getDownloadUrl).not.toHaveBeenCalled();
  });

  it("404 for an unknown invoice", async () => {
    signInAs("admin");
    const res = await request(server).get(path);
    expect(res.status).toBe(404);
    expect(getDownloadUrl).not.toHaveBeenCalled();
  });
});

describe("PATCH /api/v1/invoices/:id", () => {
  const path = `${BASE}/${ID}`;

  it("updates a live invoice and strips the file key", async () => {
    signInAs("admin");
    fakeDb.queue({ type: "income", invoiceNumber: "INV-1" }, [
      invoiceRow({ title: "Renamed", amount: "12.50" }),
    ]);

    const res = await request(server)
      .patch(path)
      .send({ title: "Renamed", amount: 12.5 });

    expect(res.status).toBe(200);
    expect(res.body.title).toBe("Renamed");
    expect(res.body).not.toHaveProperty("fileKey");
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "invoices"/);
    expect(update!.sql).toMatch(/"deleted_at" is null/);
    expect(update!.params).toEqual(
      expect.arrayContaining(["Renamed", "12.50", ID]),
    );
  });

  it("400 when switching a number-less expense to income", async () => {
    signInAs("admin");
    fakeDb.queue({ type: "expense", invoiceNumber: null });

    const res = await request(server).patch(path).send({ type: "income" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe(
      "An income invoice requires an invoice number.",
    );
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("400 when clearing the number of a stored income invoice", async () => {
    signInAs("admin");
    fakeDb.queue({ type: "income", invoiceNumber: "INV-1" });

    const res = await request(server).patch(path).send({ invoiceNumber: "" });

    expect(res.status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("an expense may clear its number", async () => {
    signInAs("admin");
    fakeDb.queue({ type: "expense", invoiceNumber: "E-1" }, [
      invoiceRow({ type: "expense", invoiceNumber: null }),
    ]);

    const res = await request(server).patch(path).send({ invoiceNumber: null });

    expect(res.status).toBe(200);
    expect(res.body.invoiceNumber).toBeNull();
  });

  it("400 (no query) for income + null number in the same patch", async () => {
    signInAs("admin");
    const res = await request(server)
      .patch(path)
      .send({ type: "income", invoiceNumber: null });
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 (no query) for an empty patch", async () => {
    signInAs("admin");
    const res = await request(server).patch(path).send({});
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("404 for an unknown invoice", async () => {
    signInAs("admin");
    const res = await request(server).patch(path).send({ title: "x" });
    expect(res.status).toBe(404);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("404 when the invoice is deleted between the read and the update", async () => {
    signInAs("admin");
    fakeDb.queue({ type: "income", invoiceNumber: "INV-1" }, []);
    const res = await request(server).patch(path).send({ title: "x" });
    expect(res.status).toBe(404);
  });

  it("409 when the new number is taken", async () => {
    signInAs("admin");
    fakeDb.queue(
      { type: "income", invoiceNumber: "INV-1" },
      uniqueViolation("invoices_invoice_number_unique"),
    );

    const res = await request(server)
      .patch(path)
      .send({ invoiceNumber: "INV-2" });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe('Invoice number "INV-2" already exists.');
  });

  it("400 when the DB income check fires (lost race)", async () => {
    signInAs("admin");
    fakeDb.queue(
      { type: "expense", invoiceNumber: "E-1" },
      Object.assign(new Error("check"), {
        code: "23514",
        constraint: "invoices_income_requires_number_chk",
      }),
    );

    const res = await request(server).patch(path).send({ type: "income" });

    expect(res.status).toBe(400);
    expect(res.body.error).toBe(
      "An income invoice requires an invoice number.",
    );
  });

  it("other update errors surface as 500", async () => {
    signInAs("admin");
    fakeDb.queue({ type: "income", invoiceNumber: "INV-1" }, new Error("boom"));
    const res = await request(server).patch(path).send({ title: "x" });
    expect(res.status).toBe(500);
  });
});

describe("DELETE /api/v1/invoices/:id", () => {
  const path = `${BASE}/${ID}`;

  it("soft-deletes a live invoice (the S3 object is kept)", async () => {
    signInAs("admin");
    fakeDb.queue([invoiceRow({ deletedAt: "2026-12-01T00:00:00.000Z" })]);

    const res = await request(server).delete(path);

    expect(res.status).toBe(200);
    expect(res.body.deletedAt).toBe("2026-12-01T00:00:00.000Z");
    expect(res.body).not.toHaveProperty("fileKey");
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(
      /^update "invoices" set .*"deleted_at" = \$2 where/,
    );
    expect(update!.sql).toMatch(/"deleted_at" is null/);
    expect(update!.params).toEqual(expect.arrayContaining([ID]));
    expect(fakeDb.find(/s3_deletion_queues/)).toHaveLength(0);
    expect(storage.deleteObject).not.toHaveBeenCalled();
  });

  it("404 for an unknown or already deleted invoice", async () => {
    signInAs("admin");
    const res = await request(server).delete(path);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Invoice not found.");
  });
});

// File recovery (AKK-302): HTTP layer only; the service logic is covered by
// invoices.recovery.spec.ts.
describe("POST /api/v1/invoices/:id/file", () => {
  const path = `${BASE}/${ID}/file`;
  const body = (over: Record<string, unknown> = {}) => ({
    fileName: "restored.pdf",
    mimeType: "application/pdf",
    sizeBytes: 1000,
    ...over,
  });

  it.each([
    ["a non-PDF type", { mimeType: "image/png" }],
    ["more than 10 MB", { sizeBytes: 10 * 1024 * 1024 + 1 }],
    ["an empty file", { sizeBytes: 0 }],
    ["a blank name", { fileName: "  " }],
  ])("400 (no query) for %s", async (_, over) => {
    signInAs("admin");
    const res = await request(server).post(path).send(body(over));
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("404 for an unknown or deleted invoice", async () => {
    signInAs("admin");
    fakeDb.queue(undefined);
    const res = await request(server).post(path).send(body());
    expect(res.status).toBe(404);
    expect(fakeDb.queries[0]!.sql).toContain('"deleted_at" is null');
    expect(getUploadUrl).not.toHaveBeenCalled();
  });

  it("409 for an intact file", async () => {
    signInAs("admin");
    fakeDb.queue(invoiceRow({ storedEtag: '"etag-1"' }));
    headObject.mockResolvedValue(storedMatching);
    const res = await request(server).post(path).send(body());
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(
      "This invoice's file is intact and cannot be replaced.",
    );
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("201 with the recovery id and a presigned POST for a missing file", async () => {
    signInAs("admin");
    fakeDb
      .queue(
        invoiceRow({
          storedEtag: '"etag-1"',
          // The driver maps timestamps to Date; the key folder derives from it.
          invoiceDate: new Date("2026-03-15T10:00:00.000Z"),
        }),
      )
      .on(/^insert into "invoice_file_recoveries"/, []);
    headObject.mockResolvedValue({ exists: false });
    getUploadUrl.mockResolvedValue({
      upload: { url: "https://s3.test/bucket", fields: { key: "k" } },
    });
    const res = await request(server).post(path).send(body());
    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      recoveryId: expect.any(String),
      upload: { url: "https://s3.test/bucket", fields: { key: "k" } },
    });
    const insert = fakeDb.writes.find((q) =>
      q.sql.startsWith('insert into "invoice_file_recoveries"'),
    );
    expect(insert?.params).toEqual(
      expect.arrayContaining([ID, "missing", FILE_KEY, ids.admin]),
    );
    const [newKey] = getUploadUrl.mock.calls[0]!;
    expect(newKey).toBe(
      `private/invoices/2026/03/${res.body.recoveryId as string}.pdf`,
    );
  });
});

describe("POST /api/v1/invoices/:id/file/confirm", () => {
  const path = `${BASE}/${ID}/file/confirm`;

  it.each([[{}], [{ recoveryId: "nope" }]])(
    "400 (no query) for body %j",
    async (body) => {
      signInAs("admin");
      const res = await request(server).post(path).send(body);
      expect(res.status).toBe(400);
      expect(fakeDb.queries).toHaveLength(0);
    },
  );

  it("404 when the recovery does not belong to this invoice", async () => {
    signInAs("admin");
    fakeDb.queue({ id: ID }, undefined);
    const res = await request(server)
      .post(path)
      .send({ recoveryId: ids.entity });
    expect(res.status).toBe(404);
    expect(fakeDb.queries[1]!.sql).toContain('"invoice_id" =');
    expect(fakeDb.queries[1]!.params).toContain(ID);
    expect(headObject).not.toHaveBeenCalled();
  });
});

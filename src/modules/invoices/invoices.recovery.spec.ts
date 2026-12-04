// Invoice file recovery (AKK-302). S3 goes through aws-sdk-client-mock; the
// database is a small stateful stand-in. Its WHERE clauses are compiled with
// the real Postgres dialect and matched on their bound params, so the
// conditional updates (old file key, not deleted, still pending) are really
// exercised, and a throwing transaction rolls the state back.
import {
  DeleteObjectCommand,
  DeleteObjectsCommand,
  HeadObjectCommand,
  NotFound,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";
import type { SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as DbModule from "../../db/index.js";

const INVOICE_ID = "11111111-1111-4111-8111-111111111111";
const OTHER_INVOICE_ID = "22222222-2222-4222-8222-222222222222";
const ADMIN = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const OTHER_ADMIN = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const OLD_KEY = `private/invoices/2026/03/${INVOICE_ID}.pdf`;
const OLD_ETAG = '"etag-confirmed"';
const TAMPERED_ETAG = '"etag-tampered"';
const NEW_ETAG = '"etag-new"';
const NEW_SIZE = 4096;

type Row = Record<string, unknown>;

const uploadedInvoice = (): Row => ({
  id: INVOICE_ID,
  type: "income",
  title: "Consulting March",
  description: null,
  invoiceNumber: "2026-0042",
  amount: "1200.00",
  currency: "EUR",
  invoiceDate: new Date("2026-03-15T10:00:00Z"),
  fileKey: OLD_KEY,
  fileName: "march.pdf",
  mimeType: "application/pdf",
  sizeBytes: 2048,
  uploadStatus: "uploaded",
  storedEtag: OLD_ETAG,
  integrityFailedAt: null,
  createdById: ADMIN,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletedAt: null,
});

const state = vi.hoisted(() => ({
  invoices: [] as Record<string, unknown>[],
  recoveries: [] as Record<string, unknown>[],
  // Every insert, by table name (catches a deletion-queue entry).
  inserts: [] as { table: string; values: Record<string, unknown> }[],
  updates: [] as { table: string; sql: string; params: unknown[] }[],
}));

vi.mock("../../db/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof DbModule>();
  const { getTableName } = await import("drizzle-orm");
  const dialect = new PgDialect({ casing: "snake_case" });
  const compile = (where: SQL) => dialect.sqlToQuery(where);

  // A row matches when every id-like value it is filtered by is among the
  // bound params, plus the null checks the service relies on.
  const invoiceMatches = (row: Row, q: { sql: string; params: unknown[] }) =>
    q.params.includes(row.id) &&
    (!q.sql.includes('"deleted_at" is null') || row.deletedAt === null) &&
    (!q.sql.includes('"integrity_failed_at" is null') ||
      row.integrityFailedAt === null) &&
    (!q.sql.includes('"file_key" =') || q.params.includes(row.fileKey));

  const recoveryMatches = (row: Row, q: { sql: string; params: unknown[] }) =>
    q.params.includes(row.id) &&
    (!q.sql.includes('"invoice_id" =') || q.params.includes(row.invoiceId)) &&
    (!q.sql.includes('"status" =') || q.params.includes(row.status));

  const rowsOf = (table: unknown) =>
    getTableName(table as never) === "invoices"
      ? { rows: state.invoices, matches: invoiceMatches }
      : getTableName(table as never) === "invoice_file_recoveries"
        ? { rows: state.recoveries, matches: recoveryMatches }
        : undefined;

  const findFirst =
    (rows: () => Row[], matches: typeof invoiceMatches) =>
    ({ where }: { where: SQL }) => {
      const q = compile(where);
      const hit = rows().find((r) => matches(r, q));
      return Promise.resolve(hit ? { ...hit } : undefined);
    };

  const dbMock = {
    query: {
      invoicesTable: {
        findFirst: findFirst(() => state.invoices, invoiceMatches),
      },
      invoiceFileRecoveriesTable: {
        findFirst: findFirst(() => state.recoveries, recoveryMatches),
      },
    },
    insert: (table: unknown) => ({
      values: (values: Row) => {
        state.inserts.push({
          table: getTableName(table as never),
          values,
        });
        const target = rowsOf(table);
        target?.rows.push({
          status: "pending",
          newEtag: null,
          confirmedById: null,
          confirmedAt: null,
          createdAt: new Date(),
          ...values,
        });
        return Object.assign(Promise.resolve([]), {
          onConflictDoUpdate: () => Promise.resolve([]),
        });
      },
    }),
    update: (table: unknown) => ({
      set: (values: Row) => ({
        where: (where: SQL) => {
          const q = compile(where);
          state.updates.push({
            table: getTableName(table as never),
            ...q,
          });
          const target = rowsOf(table)!;
          const result = target.rows
            .filter((r) => target.matches(r, q))
            .map((r) => Object.assign(r, values))
            .map((r) => ({ ...r }));
          return Object.assign(Promise.resolve(result), {
            returning: () => Promise.resolve(result),
          });
        },
      }),
    }),
    delete: () => {
      throw new Error("no row may be deleted by a file recovery");
    },
    transaction: async <T>(cb: (tx: unknown) => Promise<T>) => {
      const snapshot = structuredClone({
        invoices: state.invoices,
        recoveries: state.recoveries,
      });
      try {
        return await cb(dbMock);
      } catch (err) {
        state.invoices.splice(0, Infinity, ...snapshot.invoices);
        state.recoveries.splice(0, Infinity, ...snapshot.recoveries);
        throw err;
      }
    },
  };
  return { ...actual, db: dbMock };
});

const { invoicesService } = await import("./invoices.service.js");

const s3Mock = mockClient(S3Client);

const head = (over: Record<string, unknown> = {}) => ({
  ContentLength: 2048,
  ContentType: "application/pdf",
  ServerSideEncryption: "AES256",
  ETag: OLD_ETAG,
  ...over,
});

// Old key answers `old` (or 404 when undefined); every other key is the
// recovery upload and answers `fresh` (or 404).
const objects = (old: Row | undefined, fresh?: Row) =>
  s3Mock.on(HeadObjectCommand).callsFake((input: { Key: string }) => {
    const found = input.Key === OLD_KEY ? old : fresh;
    if (!found) {
      throw new NotFound({ message: "NotFound", $metadata: {} });
    }
    return found;
  });

const newUpload = (over: Row = {}) =>
  head({ ContentLength: NEW_SIZE, ETag: NEW_ETAG, ...over });

const replacement = {
  fileName: "march-restored.pdf",
  mimeType: "application/pdf" as const,
  sizeBytes: NEW_SIZE,
};

const start = (id = INVOICE_ID, actor = ADMIN) =>
  invoicesService.startFileRecovery(id, replacement, actor);

const confirm = (recoveryId: string, id = INVOICE_ID, actor = OTHER_ADMIN) =>
  invoicesService.confirmFileRecovery(id, recoveryId, actor);

const failure = (p: Promise<unknown>) =>
  p.then(
    () => undefined,
    (e: unknown) => e as { status: number; message: string },
  );

const invoice = () => state.invoices[0]!;

// GoBD: the old object is never deleted, overwritten or queued for deletion.
const expectOldObjectUntouched = () => {
  expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
  expect(s3Mock.commandCalls(DeleteObjectsCommand)).toHaveLength(0);
  expect(s3Mock.commandCalls(PutObjectCommand)).toHaveLength(0);
  expect(
    state.inserts.filter((i) => i.table !== "invoice_file_recoveries"),
  ).toEqual([]);
};

beforeEach(() => {
  s3Mock.reset();
  state.invoices = [uploadedInvoice()];
  state.recoveries = [];
  state.inserts = [];
  state.updates = [];
});

describe("start a file recovery", () => {
  it("accepts a flagged invoice without asking S3 and returns a presigned POST for a new key", async () => {
    invoice().integrityFailedAt = new Date("2026-11-01T00:00:00Z");

    const result = await start();

    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
    expect(result.recoveryId).toMatch(/^[0-9a-f-]{36}$/);
    expect(result.upload.url).toContain("https://");
    const newKey = `private/invoices/2026/03/${result.recoveryId}.pdf`;
    expect(result.upload.fields.key).toBe(newKey);
    expect(newKey).not.toBe(OLD_KEY);
    // Same POST policy as create: 10 MB cap and the declared type pinned.
    const policy = JSON.parse(
      Buffer.from(result.upload.fields.Policy!, "base64").toString(),
    ) as { conditions: unknown[] };
    expect(policy.conditions).toContainEqual([
      "content-length-range",
      1,
      10 * 1024 * 1024,
    ]);
    expect(result.upload.fields["Content-Type"]).toBe("application/pdf");

    expect(state.recoveries).toEqual([
      expect.objectContaining({
        id: result.recoveryId,
        invoiceId: INVOICE_ID,
        status: "pending",
        reason: "integrity_failed",
        oldFileKey: OLD_KEY,
        oldEtag: OLD_ETAG,
        newFileKey: newKey,
        newEtag: null,
        fileName: "march-restored.pdf",
        mimeType: "application/pdf",
        sizeBytes: NEW_SIZE,
        actorId: ADMIN,
      }),
    ]);
    // Nothing on the invoice changes before confirm.
    expect(invoice()).toEqual({
      ...uploadedInvoice(),
      integrityFailedAt: new Date("2026-11-01T00:00:00Z"),
    });
    expectOldObjectUntouched();
  });

  it("detects a changed ETag on the fly, flags the row like getDownloadUrl, reason integrity_failed", async () => {
    objects(head({ ETag: TAMPERED_ETAG }));

    await start();

    expect(invoice().integrityFailedAt).toEqual(expect.any(Date));
    expect(state.recoveries[0]).toEqual(
      expect.objectContaining({ reason: "integrity_failed" }),
    );
    expectOldObjectUntouched();
  });

  it("accepts a missing object with reason missing", async () => {
    objects(undefined);

    await start();

    expect(state.recoveries[0]).toEqual(
      expect.objectContaining({ reason: "missing", oldFileKey: OLD_KEY }),
    );
    expect(invoice().integrityFailedAt).toBeNull();
  });

  it("refuses an intact file with 409 and writes nothing", async () => {
    objects(head());

    const err = await failure(start());

    expect(err).toMatchObject({
      status: 409,
      message: "This invoice's file is intact and cannot be replaced.",
    });
    expect(state.recoveries).toEqual([]);
    expect(state.updates).toEqual([]);
  });

  it("refuses with 409 a legacy row without a stored ETag whose object exists", async () => {
    invoice().storedEtag = null;
    objects(head({ ETag: TAMPERED_ETAG }));

    await expect(start()).rejects.toMatchObject({ status: 409 });
    expect(state.recoveries).toEqual([]);
  });

  it("refuses a pending (never confirmed) invoice with 409", async () => {
    invoice().uploadStatus = "pending";
    objects(undefined);

    await expect(start()).rejects.toMatchObject({ status: 409 });
    expect(state.recoveries).toEqual([]);
  });

  it("answers 404 for a soft-deleted invoice", async () => {
    invoice().deletedAt = new Date();
    invoice().integrityFailedAt = new Date();

    await expect(start()).rejects.toMatchObject({ status: 404 });
    expect(state.recoveries).toEqual([]);
  });

  it("answers 404 for an unknown invoice", async () => {
    await expect(start(OTHER_INVOICE_ID)).rejects.toMatchObject({
      status: 404,
    });
  });
});

describe("confirm a file recovery", () => {
  it("restores a numbered invoice end to end: 409 download -> recover -> confirm -> download serves the new key", async () => {
    // The download hits the tampered object and flags the row.
    objects(head({ ETag: TAMPERED_ETAG }));
    await expect(
      invoicesService.getDownloadUrl(INVOICE_ID),
    ).rejects.toMatchObject({ status: 409 });
    expect(invoice().integrityFailedAt).toEqual(expect.any(Date));

    const { recoveryId } = await start();
    const newKey = state.recoveries[0]!.newFileKey as string;
    objects(head({ ETag: TAMPERED_ETAG }), newUpload());

    const before = Date.now();
    const result = await confirm(recoveryId);

    // Same id, number, amount, dates; new file metadata; key stays hidden.
    expect(result).toEqual(
      expect.objectContaining({
        id: INVOICE_ID,
        invoiceNumber: "2026-0042",
        amount: "1200.00",
        invoiceDate: new Date("2026-03-15T10:00:00Z"),
        fileName: "march-restored.pdf",
        sizeBytes: NEW_SIZE,
        uploadStatus: "uploaded",
      }),
    );
    expect(result).not.toHaveProperty("fileKey");
    expect(result).not.toHaveProperty("storedEtag");
    expect(result).not.toHaveProperty("integrityFailedAt");
    expect(invoice()).toEqual(
      expect.objectContaining({
        fileKey: newKey,
        storedEtag: NEW_ETAG,
        integrityFailedAt: null,
      }),
    );

    // Audit row links old and new object, with actors and times.
    const audit = state.recoveries[0]!;
    expect(audit).toEqual(
      expect.objectContaining({
        status: "confirmed",
        reason: "integrity_failed",
        oldFileKey: OLD_KEY,
        oldEtag: OLD_ETAG,
        newFileKey: newKey,
        newEtag: NEW_ETAG,
        actorId: ADMIN,
        confirmedById: OTHER_ADMIN,
      }),
    );
    expect(audit.createdAt).toEqual(expect.any(Date));
    expect((audit.confirmedAt as Date).getTime()).toBeGreaterThanOrEqual(
      before,
    );

    // The download now signs the new key.
    s3Mock.resetHistory();
    const { url } = await invoicesService.getDownloadUrl(INVOICE_ID);
    expect(url).toContain(newKey);
    expect(url).not.toContain(OLD_KEY);
    expect(
      s3Mock.commandCalls(HeadObjectCommand).map((c) => c.args[0].input.Key),
    ).toEqual([newKey]);

    expectOldObjectUntouched();
  });

  it("recovers a missing object", async () => {
    objects(undefined);
    const { recoveryId } = await start();
    objects(undefined, newUpload());

    await confirm(recoveryId);

    expect(invoice().fileKey).toBe(state.recoveries[0]!.newFileKey);
    expect(state.recoveries[0]).toEqual(
      expect.objectContaining({ status: "confirmed", reason: "missing" }),
    );
    expectOldObjectUntouched();
  });

  // Same checks and same errors as the normal confirm, but nothing is
  // removed: invoice and recovery row stay exactly as they were.
  it.each([
    ["a different size", { ContentLength: NEW_SIZE + 1 }],
    ["a different Content-Type", { ContentType: "text/html" }],
    ["no server-side encryption", { ServerSideEncryption: undefined }],
    ["more than 10 MB", { ContentLength: 10 * 1024 * 1024 + 1 }],
  ])("refuses %s with 422 and changes nothing", async (_, over) => {
    invoice().integrityFailedAt = new Date(0);
    const { recoveryId } = await start();
    const invoiceBefore = { ...invoice() };
    const recoveryBefore = { ...state.recoveries[0]! };
    objects(undefined, newUpload(over));

    const err = await failure(confirm(recoveryId));

    expect(err).toMatchObject({
      status: 422,
      message:
        "The uploaded file does not match the declared size/type. Please upload it again.",
    });
    expect(invoice()).toEqual(invoiceBefore);
    expect(state.recoveries[0]).toEqual(recoveryBefore);
    expect(state.updates).toEqual([]);
    expectOldObjectUntouched();
  });

  it("answers 409 like the normal confirm when nothing was uploaded yet", async () => {
    invoice().integrityFailedAt = new Date(0);
    const { recoveryId } = await start();
    objects(undefined, undefined);

    await expect(confirm(recoveryId)).rejects.toMatchObject({
      status: 409,
      message: "The file has not been uploaded yet.",
    });
    expect(state.recoveries[0]!.status).toBe("pending");
    expect(invoice().fileKey).toBe(OLD_KEY);
  });

  it("lets only one of two parallel recoveries win; the stale one gets 409 and is rolled back", async () => {
    invoice().integrityFailedAt = new Date(0);
    const first = await start();
    const second = await start(INVOICE_ID, OTHER_ADMIN);
    objects(undefined, newUpload());

    await confirm(first.recoveryId);
    const winnerKey = invoice().fileKey;

    const err = await failure(confirm(second.recoveryId));

    expect(err).toMatchObject({
      status: 409,
      message: "The invoice file changed while recovering. Please retry.",
    });
    expect(invoice().fileKey).toBe(winnerKey);
    expect(state.recoveries[1]).toEqual(
      expect.objectContaining({
        status: "pending",
        newEtag: null,
        confirmedAt: null,
      }),
    );
    // The guard is on the old key and on the invoice not being deleted.
    const guard = state.updates.filter((u) => u.table === "invoices").at(-1)!;
    expect(guard.sql).toContain('"file_key" =');
    expect(guard.sql).toContain('"deleted_at" is null');
    expect(guard.params).toContain(OLD_KEY);
    expectOldObjectUntouched();
  });

  it("rolls the invoice back when the recovery row was confirmed in between", async () => {
    invoice().integrityFailedAt = new Date(0);
    const { recoveryId } = await start();
    s3Mock.on(HeadObjectCommand).callsFake(() => {
      // A parallel confirm of the same recovery finished its audit update.
      state.recoveries[0]!.status = "confirmed";
      return newUpload();
    });

    await expect(confirm(recoveryId)).rejects.toMatchObject({ status: 409 });
    expect(invoice().fileKey).toBe(OLD_KEY);
    expect(invoice().integrityFailedAt).toEqual(new Date(0));
  });

  it("answers 409 for an already confirmed recovery", async () => {
    invoice().integrityFailedAt = new Date(0);
    const { recoveryId } = await start();
    objects(undefined, newUpload());
    await confirm(recoveryId);

    await expect(confirm(recoveryId)).rejects.toMatchObject({
      status: 409,
      message: "This file recovery is already confirmed.",
    });
  });

  it("answers 404 for a recoveryId that belongs to another invoice", async () => {
    state.invoices.push({
      ...uploadedInvoice(),
      id: OTHER_INVOICE_ID,
      invoiceNumber: "2026-0043",
      fileKey: `private/invoices/2026/03/${OTHER_INVOICE_ID}.pdf`,
      integrityFailedAt: new Date(0),
    });
    const other = await start(OTHER_INVOICE_ID);
    objects(undefined, newUpload());

    await expect(confirm(other.recoveryId)).rejects.toMatchObject({
      status: 404,
      message: "File recovery not found.",
    });
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
    expect(invoice().fileKey).toBe(OLD_KEY);
    expect(state.invoices[1]!.fileKey).not.toBe(
      state.recoveries[0]!.newFileKey,
    );
  });

  it("answers 404 when the invoice was soft-deleted after the recovery started", async () => {
    invoice().integrityFailedAt = new Date(0);
    const { recoveryId } = await start();
    invoice().deletedAt = new Date();
    objects(undefined, newUpload());

    await expect(confirm(recoveryId)).rejects.toMatchObject({ status: 404 });
    expect(state.recoveries[0]!.status).toBe("pending");
  });
});

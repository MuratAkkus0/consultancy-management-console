// Invoice confirm parity with documents (AKK-178 F2) and the confirmed-object
// pin on download (AKK-178 F1/F3). S3 goes through aws-sdk-client-mock, the
// database is a small stand-in for the drizzle calls the service makes.
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  NotFound,
  S3Client,
} from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as DbModule from "../../db/index.js";

const MAX = 10 * 1024 * 1024; // 10485760

const KEY = "private/invoices/2026/12/i1.pdf";
const CONFIRMED_ETAG = '"etag-confirmed"';
const REPLACED_ETAG = '"etag-replaced"';

const pendingInvoice = () => ({
  id: "i1",
  type: "expense" as const,
  title: "Office rent",
  description: null,
  invoiceNumber: "R-1",
  amount: "100.00",
  currency: "EUR",
  invoiceDate: new Date(0),
  fileKey: KEY,
  fileName: "rent.pdf",
  mimeType: "application/pdf",
  sizeBytes: 2048,
  uploadStatus: "pending" as "pending" | "uploaded",
  storedEtag: null as string | null,
  integrityFailedAt: null as Date | null,
  createdById: "a1",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletedAt: null as Date | null,
});

const db = vi.hoisted(() => ({
  row: undefined as Record<string, unknown> | undefined,
  updates: [] as Record<string, unknown>[],
  deletes: 0,
  inserts: [] as Record<string, unknown>[],
  insertFails: false,
  // The conditional UPDATE matches nothing (status already moved on).
  updateMisses: false,
}));

vi.mock("../../db/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof DbModule>();
  const update = () => ({
    set: (values: Record<string, unknown>) => {
      db.updates.push(values);
      const result =
        db.row && !db.updateMisses ? [{ ...db.row, ...values }] : [];
      const where = () =>
        Object.assign(Promise.resolve(result), {
          returning: () => Promise.resolve(result),
        });
      return { where };
    },
  });
  const del = () => ({
    where: () => {
      db.deletes += 1;
      return Promise.resolve([]);
    },
  });
  const insert = () => ({
    values: (values: Record<string, unknown>) => ({
      onConflictDoUpdate: () => {
        if (db.insertFails) return Promise.reject(new Error("db down"));
        db.inserts.push(values);
        return Promise.resolve([]);
      },
    }),
  });
  return {
    ...actual,
    db: {
      query: {
        invoicesTable: { findFirst: () => Promise.resolve(db.row) },
      },
      update,
      delete: del,
      insert,
    },
  };
});

const log = vi.hoisted(() => ({
  warn: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
  debug: vi.fn(),
}));
vi.mock("../../lib/logger.js", () => ({ logger: { child: () => log } }));

const { invoicesService } = await import("./invoices.service.js");

const s3Mock = mockClient(S3Client);

const stored = (over: {
  ContentLength?: number | undefined;
  ContentType?: string | undefined;
  ServerSideEncryption?: "AES256" | "aws:kms" | undefined;
  ETag?: string | undefined;
}) =>
  s3Mock.on(HeadObjectCommand).resolves({
    ContentLength: 2048,
    ContentType: "application/pdf",
    ServerSideEncryption: "AES256",
    ETag: CONFIRMED_ETAG,
    ...over,
  });

const confirm = () => invoicesService.confirmUpload("i1");

// 422, the row is removed (never flipped to uploaded), the object is deleted
// now and queued for a second delete once the POST policy has expired.
const expectRejected = async () => {
  const before = Date.now();
  const err = await confirm().then(
    () => undefined,
    (e: unknown) => e as { status: number; message: string },
  );
  expect(err?.status).toBe(422);
  // Safe message: no key, no sizes.
  expect(err?.message).toBe(
    "The uploaded file does not match the declared size/type. Please upload it again.",
  );
  expect(db.updates).toEqual([]);
  expect(db.deletes).toBe(1);
  expect(db.inserts).toHaveLength(1);
  const queued = db.inserts[0] as { objectKey: string; nextAttemptAt: Date };
  expect(queued.objectKey).toBe(KEY);
  expect(queued.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(
    before + 180 * 1000,
  );
};

beforeEach(() => {
  s3Mock.reset();
  s3Mock.on(DeleteObjectCommand).resolves({});
  db.row = pendingInvoice();
  db.updates = [];
  db.deletes = 0;
  db.inserts = [];
  db.insertFails = false;
  db.updateMisses = false;
  log.warn.mockClear();
  log.error.mockClear();
});

describe("invoice confirm upload (F2 parity with documents)", () => {
  it("rejects an object of 10 MB + 1 with 422 and deletes it", async () => {
    db.row = { ...pendingInvoice(), sizeBytes: MAX + 1 };
    stored({ ContentLength: MAX + 1 });

    await expectRejected();
    const deletes = s3Mock.commandCalls(DeleteObjectCommand);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.args[0].input).toEqual(
      expect.objectContaining({ Key: KEY }),
    );
  });

  it("rejects a size that differs from the declared sizeBytes", async () => {
    stored({ ContentLength: 2049 });

    await expectRejected();
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1);
  });

  it("rejects a Content-Type other than application/pdf", async () => {
    stored({ ContentType: "text/html" });

    await expectRejected();
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1);
  });

  it("rejects an object stored without server-side encryption", async () => {
    stored({ ServerSideEncryption: undefined });

    await expectRejected();
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1);
  });

  it("still queues the object when the S3 delete fails", async () => {
    stored({ ContentLength: 2049 });
    s3Mock.on(DeleteObjectCommand).rejects(new Error("SlowDown"));

    await expectRejected();
  });

  it("still answers 422 when both the delete and the queue fail", async () => {
    stored({ ContentLength: 2049 });
    s3Mock.on(DeleteObjectCommand).rejects(new Error("SlowDown"));
    db.insertFails = true;

    await expect(confirm()).rejects.toMatchObject({ status: 422 });
    expect(db.updates).toEqual([]);
  });

  it("warns with the invoice id only when S3 returns no ETag", async () => {
    stored({ ETag: undefined });

    const result = await confirm();

    // Behaviour unchanged: confirm succeeds and stores NULL.
    expect(result).toEqual(
      expect.objectContaining({ id: "i1", uploadStatus: "uploaded" }),
    );
    expect(db.updates).toEqual([
      { uploadStatus: "uploaded", storedEtag: null },
    ]);
    expect(log.warn).toHaveBeenCalledOnce();
    const [fields, message] = log.warn.mock.calls[0]!;
    // IDs only: no object key, file name or other user data.
    expect(fields).toEqual({ invoiceId: "i1" });
    expect(message).toMatch(/no ETag/);
    expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(/rent|private\//);
  });

  it("does not warn when S3 returns an ETag", async () => {
    stored({});

    await confirm();

    expect(log.warn).not.toHaveBeenCalled();
  });

  it("marks a matching object as uploaded and pins its ETag", async () => {
    stored({});

    const result = await confirm();

    expect(result).toEqual(
      expect.objectContaining({ id: "i1", uploadStatus: "uploaded" }),
    );
    expect(db.updates).toEqual([
      { uploadStatus: "uploaded", storedEtag: CONFIRMED_ETAG },
    ]);
    expect(db.deletes).toBe(0);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
  });

  it("keeps the confirm response shape (no key or integrity columns)", async () => {
    stored({});

    const result = await confirm();

    expect(Object.keys(result).sort()).toEqual(
      [
        "amount",
        "createdAt",
        "createdById",
        "currency",
        "deletedAt",
        "description",
        "fileName",
        "id",
        "invoiceDate",
        "invoiceNumber",
        "mimeType",
        "sizeBytes",
        "title",
        "type",
        "updatedAt",
        "uploadStatus",
      ].sort(),
    );
  });

  it("keeps 409 for a missing object and touches nothing", async () => {
    s3Mock
      .on(HeadObjectCommand)
      .rejects(new NotFound({ message: "NotFound", $metadata: {} }));

    await expect(confirm()).rejects.toMatchObject({ status: 409 });
    expect(db.updates).toEqual([]);
    expect(db.deletes).toBe(0);
  });

  it("is idempotent for an already uploaded invoice without asking S3", async () => {
    db.row = { ...pendingInvoice(), uploadStatus: "uploaded" };

    await expect(confirm()).resolves.toEqual(
      expect.objectContaining({ uploadStatus: "uploaded" }),
    );
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  // AKK-170: the pending-upload cleanup can remove the row between confirm's
  // read and its UPDATE. The HEAD call is the point in between.
  it("answers 409 (expired), not success, when the cleanup removed the row meanwhile", async () => {
    s3Mock.on(HeadObjectCommand).callsFake(() => {
      db.row = undefined;
      return {
        ContentLength: 2048,
        ContentType: "application/pdf",
        ServerSideEncryption: "AES256",
        ETag: CONFIRMED_ETAG,
      };
    });

    await expect(confirm()).rejects.toMatchObject({
      status: 409,
      message: "This upload has expired. Please start a new upload.",
    });
  });

  it("stays idempotent when a parallel confirm won the UPDATE", async () => {
    s3Mock.on(HeadObjectCommand).callsFake(() => {
      db.row = {
        ...pendingInvoice(),
        uploadStatus: "uploaded",
        storedEtag: CONFIRMED_ETAG,
      };
      db.updateMisses = true;
      return {
        ContentLength: 2048,
        ContentType: "application/pdf",
        ServerSideEncryption: "AES256",
        ETag: CONFIRMED_ETAG,
      };
    });

    await expect(confirm()).resolves.toEqual(
      expect.objectContaining({ id: "i1", uploadStatus: "uploaded" }),
    );
  });
});

describe("invoice download after confirm (F1)", () => {
  const download = () => invoicesService.getDownloadUrl("i1");

  beforeEach(() => {
    db.row = {
      ...pendingInvoice(),
      uploadStatus: "uploaded",
      storedEtag: CONFIRMED_ETAG,
    };
  });

  it("refuses with 409 and flags the row when the object was re-uploaded after confirm", async () => {
    stored({ ETag: REPLACED_ETAG, ContentLength: 9999 });

    await expect(download()).rejects.toMatchObject({
      status: 409,
      message:
        "The stored file no longer matches the confirmed upload. Please upload it again.",
    });
    expect(db.updates).toEqual([{ integrityFailedAt: expect.any(Date) }]);
  });

  it("signs the URL when the stored object is still the confirmed one", async () => {
    stored({});

    const { url } = await download();

    expect(url).toContain("X-Amz-Signature=");
    expect(db.updates).toEqual([]);
  });

  it("refuses a flagged row without asking S3", async () => {
    db.row = { ...db.row!, integrityFailedAt: new Date(0) };

    await expect(download()).rejects.toMatchObject({ status: 409 });
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  it("returns 404 when the confirmed object is gone", async () => {
    s3Mock
      .on(HeadObjectCommand)
      .rejects(new NotFound({ message: "NotFound", $metadata: {} }));

    await expect(download()).rejects.toMatchObject({ status: 404 });
  });
});

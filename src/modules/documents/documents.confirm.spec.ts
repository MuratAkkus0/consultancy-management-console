// Confirm-upload validation (AKK-138/1) and the confirmed-object pin on
// download (AKK-178 F1/F3). S3 goes through aws-sdk-client-mock, the database
// is a small stand-in for the drizzle calls the service makes.
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  S3Client,
} from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as DbModule from "../../db/index.js";

const MAX = 10 * 1024 * 1024; // 10485760

const KEY = "private/students/s1/documents/passport-abc.pdf";

const pendingDocument = () => ({
  id: "d1",
  studentId: "s1",
  uploadedById: "s1",
  documentTypeId: "t1",
  status: "pending" as "pending" | "uploaded",
  reviewStatus: "pending",
  documentName: "passport.pdf",
  documentKey: KEY,
  mimeType: "application/pdf",
  sizeBytes: 2048,
  storedEtag: null as string | null,
  integrityFailedAt: null as Date | null,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletedAt: null as Date | null,
});

const db = vi.hoisted(() => ({
  row: undefined as Record<string, unknown> | undefined,
  updates: [] as Record<string, unknown>[],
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
        documentsTable: { findFirst: () => Promise.resolve(db.row) },
      },
      update,
      insert,
      // Only built into the consultant scope, never awaited.
      select: () => ({ from: () => ({ where: () => ({}) }) }),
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

const notifyUploaded = vi.hoisted(() => vi.fn());
vi.mock("./documents.notifications.js", () => ({
  notifyDocumentUploaded: notifyUploaded,
  notifyDocumentReviewed: vi.fn(),
}));

const { documentsService } = await import("./documents.service.js");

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

const CONFIRMED_ETAG = '"etag-confirmed"';
const REPLACED_ETAG = '"etag-replaced"';

// Delayed re-delete: no earlier than the POST policy's TTL (120 s) + 60 s.
const expectDelayedDeletionQueued = (from: number) => {
  expect(db.inserts).toHaveLength(1);
  const row = db.inserts[0] as { objectKey: string; nextAttemptAt: Date };
  expect(row.objectKey).toBe(KEY);
  expect(row.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(from + 180 * 1000);
};

const confirmPaths = [
  ["student", () => documentsService.confirmUploadForStudent("s1", "d1")],
  ["consultant", () => documentsService.confirmUploadForConsultant("c1", "d1")],
  ["admin", () => documentsService.confirmUploadForAdmin("d1")],
] as const;

const expectRejected = async (confirm: () => Promise<unknown>) => {
  const err = await confirm().then(
    () => undefined,
    (e: unknown) => e as { status: number; message: string },
  );
  expect(err?.status).toBe(422);
  // Safe message: no key, no sizes.
  expect(err?.message).toBe(
    "The uploaded file does not match the declared size/type. Please upload it again.",
  );
  // The row is soft-deleted, never flipped to uploaded.
  expect(db.updates).toHaveLength(1);
  expect(db.updates[0]).toEqual({ deletedAt: expect.any(Date) });
  expect(db.updates.some((u) => u.status === "uploaded")).toBe(false);
  expect(notifyUploaded).not.toHaveBeenCalled();
};

beforeEach(() => {
  s3Mock.reset();
  s3Mock.on(DeleteObjectCommand).resolves({});
  db.row = pendingDocument();
  db.updates = [];
  db.inserts = [];
  db.insertFails = false;
  db.updateMisses = false;
  notifyUploaded.mockClear();
  log.warn.mockClear();
  log.error.mockClear();
});

describe.each(confirmPaths)("confirm upload (%s)", (_role, confirm) => {
  it("rejects an object above 10 MB with 422 and deletes it", async () => {
    db.row = { ...pendingDocument(), sizeBytes: MAX + 1 };
    stored({ ContentLength: MAX + 1 });
    const before = Date.now();

    await expectRejected(confirm);
    const deletes = s3Mock.commandCalls(DeleteObjectCommand);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.args[0].input).toEqual(
      expect.objectContaining({ Key: KEY }),
    );
    // F3: a re-POST with the still-valid policy would leave an orphan under
    // the soft-deleted row, so the key is deleted again after the window.
    expectDelayedDeletionQueued(before);
  });

  it("rejects a size that differs from the declared sizeBytes", async () => {
    stored({ ContentLength: 2049 });

    await expectRejected(confirm);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1);
  });

  it("rejects a Content-Type that differs from the declared mimeType", async () => {
    stored({ ContentType: "text/html" });

    await expectRejected(confirm);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1);
  });

  it("warns with IDs only when S3 returns no ETag", async () => {
    stored({ ETag: undefined });

    const result = await confirm();

    // Behaviour unchanged: confirm succeeds and stores NULL.
    expect(result).toEqual(
      expect.objectContaining({ id: "d1", status: "uploaded" }),
    );
    expect(db.updates).toEqual([{ status: "uploaded", storedEtag: null }]);
    expect(log.warn).toHaveBeenCalledOnce();
    const [fields, message] = log.warn.mock.calls[0]!;
    // IDs only: no object key, file name or other user data.
    expect(fields).toEqual({ documentId: "d1", studentId: "s1" });
    expect(message).toMatch(/no ETag/);
    expect(JSON.stringify(log.warn.mock.calls)).not.toMatch(
      /passport|private\//,
    );
  });

  it("does not warn when S3 returns an ETag", async () => {
    stored({});

    await confirm();

    expect(log.warn).not.toHaveBeenCalled();
  });

  it("marks a matching object as uploaded", async () => {
    stored({});

    const result = await confirm();

    expect(result).toEqual(
      expect.objectContaining({ id: "d1", status: "uploaded" }),
    );
    expect(result).not.toHaveProperty("documentKey");
    // F1: the confirmed ETag is pinned on the row.
    expect(db.updates).toEqual([
      { status: "uploaded", storedEtag: CONFIRMED_ETAG },
    ]);
    expect(notifyUploaded).toHaveBeenCalledOnce();
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
  });
});

describe("confirm upload (shared rules)", () => {
  const confirm = () => documentsService.confirmUploadForStudent("s1", "d1");

  it("accepts a Content-Type that differs only in case or parameters", async () => {
    stored({ ContentType: "Application/PDF; charset=binary" });

    await expect(confirm()).resolves.toEqual(
      expect.objectContaining({ status: "uploaded" }),
    );
  });

  it("rejects an object stored without server-side encryption", async () => {
    stored({ ServerSideEncryption: undefined });

    await expectRejected(confirm);
  });

  it("rejects an object with an unknown size", async () => {
    stored({ ContentLength: undefined });

    await expectRejected(confirm);
  });

  it("leaves the queued deletion to the worker when the S3 delete fails", async () => {
    stored({ ContentLength: MAX + 1 });
    s3Mock.on(DeleteObjectCommand).rejects(new Error("SlowDown"));
    const before = Date.now();

    await expectRejected(confirm);
    expectDelayedDeletionQueued(before);
  });

  it("still answers 422 when both the delete and the queue fail", async () => {
    stored({ ContentType: "image/png" });
    s3Mock.on(DeleteObjectCommand).rejects(new Error("SlowDown"));
    db.insertFails = true;

    await expectRejected(confirm);
  });

  it("keeps the confirm response shape (no key or integrity columns)", async () => {
    stored({});

    const result = await confirm();

    expect(Object.keys(result).sort()).toEqual(
      [
        "createdAt",
        "deletedAt",
        "documentName",
        "documentTypeId",
        "id",
        "mimeType",
        "reviewStatus",
        "sizeBytes",
        "status",
        "studentId",
        "updatedAt",
        "uploadedById",
      ].sort(),
    );
  });

  it("keeps 409 for a missing object and touches nothing", async () => {
    s3Mock
      .on(HeadObjectCommand)
      .rejects(new NotFound({ message: "NotFound", $metadata: {} }));

    await expect(confirm()).rejects.toMatchObject({ status: 409 });
    expect(db.updates).toEqual([]);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
  });

  it("is idempotent for an already uploaded document without asking S3", async () => {
    db.row = { ...pendingDocument(), status: "uploaded" };

    await expect(confirm()).resolves.toEqual(
      expect.objectContaining({ status: "uploaded" }),
    );
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
    expect(db.updates).toEqual([]);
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
    expect(notifyUploaded).not.toHaveBeenCalled();
  });

  it("stays idempotent when a parallel confirm won the UPDATE", async () => {
    s3Mock.on(HeadObjectCommand).callsFake(() => {
      db.row = {
        ...pendingDocument(),
        status: "uploaded",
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
      expect.objectContaining({ id: "d1", status: "uploaded" }),
    );
  });

  it("returns 404 for an unknown document", async () => {
    db.row = undefined;

    await expect(confirm()).rejects.toMatchObject({ status: 404 });
  });
});

// AKK-178 F1: a presigned POST stays valid for its TTL after confirm, so the
// bytes under the key can be replaced. A download must then serve the
// confirmed object or refuse; it never signs a URL for the replacement.
const downloadPaths = [
  ["student", () => documentsService.getDownloadUrlForStudent("s1", "d1")],
  [
    "consultant",
    () => documentsService.getDownloadUrlForConsultant("c1", "d1"),
  ],
  ["admin", () => documentsService.getDownloadUrl("d1")],
] as const;

const confirmedDocument = () => ({
  ...pendingDocument(),
  status: "uploaded" as const,
  storedEtag: CONFIRMED_ETAG,
});

describe.each(downloadPaths)(
  "download after confirm (%s)",
  (_role, download) => {
    beforeEach(() => {
      db.row = confirmedDocument();
    });

    it("refuses with 409 and flags the row when the object was re-uploaded after confirm", async () => {
      // Re-upload after confirm: S3 now reports a different ETag.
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

      expect(url).toContain(encodeURIComponent(KEY).replace(/%2F/g, "/"));
      expect(url).toContain("X-Amz-Signature=");
      expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(1);
      expect(db.updates).toEqual([]);
    });

    it("refuses a flagged row without asking S3", async () => {
      db.row = { ...confirmedDocument(), integrityFailedAt: new Date(0) };

      await expect(download()).rejects.toMatchObject({ status: 409 });
      expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
    });
  },
);

describe("download after confirm (shared rules)", () => {
  const download = () => documentsService.getDownloadUrl("d1");

  it("returns 404 when the confirmed object is gone", async () => {
    db.row = confirmedDocument();
    s3Mock
      .on(HeadObjectCommand)
      .rejects(new NotFound({ message: "NotFound", $metadata: {} }));

    await expect(download()).rejects.toMatchObject({ status: 404 });
    expect(db.updates).toEqual([]);
  });

  it("still serves a row confirmed before the ETag was recorded", async () => {
    // Its upload window closed long ago, so nobody could have replaced it.
    db.row = { ...confirmedDocument(), storedEtag: null };

    await expect(download()).resolves.toHaveProperty("url");
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  it("never sends a GetObject to S3 (the URL is signed locally)", async () => {
    db.row = confirmedDocument();
    stored({ ETag: REPLACED_ETAG });

    await expect(download()).rejects.toMatchObject({ status: 409 });
    expect(s3Mock.commandCalls(GetObjectCommand)).toHaveLength(0);
  });
});

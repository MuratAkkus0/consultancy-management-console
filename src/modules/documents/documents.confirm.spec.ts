// Confirm-upload validation (AKK-138/1). S3 goes through aws-sdk-client-mock,
// the database is a small stand-in for the drizzle calls confirm makes.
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
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletedAt: null as Date | null,
});

const db = vi.hoisted(() => ({
  row: undefined as Record<string, unknown> | undefined,
  updates: [] as Record<string, unknown>[],
}));

vi.mock("../../db/index.js", async (importOriginal) => {
  const actual = await importOriginal<typeof DbModule>();
  const update = () => ({
    set: (values: Record<string, unknown>) => {
      db.updates.push(values);
      const result = db.row ? [{ ...db.row, ...values }] : [];
      const where = () =>
        Object.assign(Promise.resolve(result), {
          returning: () => Promise.resolve(result),
        });
      return { where };
    },
  });
  return {
    ...actual,
    db: {
      query: {
        documentsTable: { findFirst: () => Promise.resolve(db.row) },
      },
      update,
      // Only built into the consultant scope, never awaited.
      select: () => ({ from: () => ({ where: () => ({}) }) }),
    },
  };
});

const queue = vi.hoisted(() => vi.fn(() => Promise.resolve()));
vi.mock("../../lib/service-helpers.js", () => ({
  addS3DocumentsToDeletionQueue: queue,
}));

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
}) =>
  s3Mock.on(HeadObjectCommand).resolves({
    ContentLength: 2048,
    ContentType: "application/pdf",
    ServerSideEncryption: "AES256",
    ...over,
  });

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
  queue.mockClear();
  notifyUploaded.mockClear();
});

describe.each(confirmPaths)("confirm upload (%s)", (_role, confirm) => {
  it("rejects an object above 10 MB with 422 and deletes it", async () => {
    db.row = { ...pendingDocument(), sizeBytes: MAX + 1 };
    stored({ ContentLength: MAX + 1 });

    await expectRejected(confirm);
    const deletes = s3Mock.commandCalls(DeleteObjectCommand);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.args[0].input).toEqual(
      expect.objectContaining({ Key: KEY }),
    );
    expect(queue).not.toHaveBeenCalled();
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

  it("marks a matching object as uploaded", async () => {
    stored({});

    const result = await confirm();

    expect(result).toEqual(
      expect.objectContaining({ id: "d1", status: "uploaded" }),
    );
    expect(result).not.toHaveProperty("documentKey");
    expect(db.updates).toEqual([{ status: "uploaded" }]);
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

  it("queues the object for the deletion worker when the S3 delete fails", async () => {
    stored({ ContentLength: MAX + 1 });
    s3Mock.on(DeleteObjectCommand).rejects(new Error("SlowDown"));

    await expectRejected(confirm);
    expect(queue).toHaveBeenCalledWith([KEY]);
  });

  it("still answers 422 when both the delete and the queue fail", async () => {
    stored({ ContentType: "image/png" });
    s3Mock.on(DeleteObjectCommand).rejects(new Error("SlowDown"));
    queue.mockRejectedValueOnce(new Error("db down"));

    await expectRejected(confirm);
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

  it("returns 404 for an unknown document", async () => {
    db.row = undefined;

    await expect(confirm()).rejects.toMatchObject({ status: 404 });
  });
});

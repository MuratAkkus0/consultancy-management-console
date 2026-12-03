// Student-scoped document service paths (used by /api/v1/me/documents). The
// student id always comes from the session, so these tests pin that it is
// bound into every statement and that another student's rows are a 404.
// Database: SQL-recording fake; S3: aws-sdk-client-mock (never reached).
import { HeadObjectCommand, S3Client } from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);

const notify = vi.hoisted(() => ({ uploaded: vi.fn() }));
vi.mock("./documents.notifications.js", () => ({
  notifyDocumentUploaded: notify.uploaded,
  notifyDocumentReviewed: vi.fn(),
}));

import { fakeDb } from "../../test/fake-db.js";
import { ids } from "../../test/auth-session.js";

const { documentsService } = await import("./documents.service.js");

const s3Mock = mockClient(S3Client);

const DOC_ID = "00000000-0000-4000-8000-0000000000d1";
const TYPE_ID = "00000000-0000-4000-8000-0000000000f1";

const row = (over: Record<string, unknown> = {}) => ({
  id: DOC_ID,
  studentId: ids.student,
  uploadedById: ids.student,
  documentTypeId: TYPE_ID,
  status: "pending",
  reviewStatus: "pending",
  documentName: "cv.png",
  documentKey: `private/students/${ids.student}/documents/cv-x.png`,
  mimeType: "image/png",
  sizeBytes: 10,
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletedAt: null,
  ...over,
});

const rejection = (p: Promise<unknown>) =>
  p.then(
    () => {
      throw new Error("expected a rejection");
    },
    (e: unknown) => e as { status: number; message: string },
  );

beforeEach(() => {
  fakeDb.reset();
  s3Mock.reset();
  notify.uploaded.mockClear();
});

describe("createForStudent", () => {
  const data = {
    documentName: "cv.png",
    documentTypeId: TYPE_ID,
    mimeType: "image/png" as const,
    sizeBytes: 10,
  };

  it("404s for an unknown or retired type without inserting", async () => {
    const err = await rejection(
      documentsService.createForStudent(ids.student, data),
    );
    expect(err.status).toBe(404);
    expect(err.message).toBe("Document type not found.");
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("records the student as owner and uploader", async () => {
    fakeDb.queue({ id: TYPE_ID, code: "cv" }, [row()]);

    const result = await documentsService.createForStudent(ids.student, data);

    expect(result.document).not.toHaveProperty("documentKey");
    expect(result.upload.fields.key).toMatch(
      new RegExp(`^private/students/${ids.student}/documents/cv-.+\\.png$`),
    );
    const [insert] = fakeDb.writes;
    const studentParams = insert!.params.filter((p) => p === ids.student);
    // student_id and uploaded_by_id
    expect(studentParams).toHaveLength(2);
    expect(s3Mock.calls()).toHaveLength(0);
  });
});

describe("confirmUploadForStudent", () => {
  it("is scoped to the session student", async () => {
    const err = await rejection(
      documentsService.confirmUploadForStudent(ids.student, DOC_ID),
    );
    expect(err.status).toBe(404);
    const [q] = fakeDb.queries;
    expect(q!.params).toEqual(expect.arrayContaining([DOC_ID, ids.student]));
    expect(q!.sql).toMatch(/"deleted_at" is null/);
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it("flips a verified upload to uploaded, still scoped to the student", async () => {
    s3Mock.on(HeadObjectCommand).resolves({
      ContentLength: 10,
      ContentType: "image/png",
      ServerSideEncryption: "AES256",
    });
    const updated = row({ status: "uploaded" });
    fakeDb.queue(row(), [updated]);

    const result = await documentsService.confirmUploadForStudent(
      ids.student,
      DOC_ID,
    );

    expect(result).toEqual(expect.objectContaining({ status: "uploaded" }));
    expect(fakeDb.writes[0]!.params).toEqual(
      expect.arrayContaining(["uploaded", DOC_ID, ids.student, "pending"]),
    );
    expect(notify.uploaded).toHaveBeenCalledWith(updated);
  });
});

describe("listForStudent", () => {
  it("lists the student's own live documents, pending included", async () => {
    fakeDb.queue([row()], 1);

    const result = await documentsService.listForStudent(ids.student, {
      page: 1,
      limit: 20,
    });

    expect(result).toEqual({ data: [row()], total: 1 });
    const [list, count] = fakeDb.queries;
    expect(list!.params).toContain(ids.student);
    expect(list!.params).not.toContain("uploaded");
    expect(count!.params).toEqual([ids.student]);
  });

  it("filters by document type", async () => {
    await documentsService.listForStudent(ids.student, {
      page: 3,
      limit: 10,
      documentTypeId: TYPE_ID,
    });

    const [list, count] = fakeDb.queries;
    // offset (3 - 1) * 10
    expect(list!.params).toEqual(
      expect.arrayContaining([ids.student, TYPE_ID, 10, 20]),
    );
    expect(count!.params).toEqual([ids.student, TYPE_ID]);
  });
});

describe("getDownloadUrlForStudent", () => {
  it("404s for another student's or a pending document", async () => {
    const err = await rejection(
      documentsService.getDownloadUrlForStudent(ids.student, DOC_ID),
    );
    expect(err.status).toBe(404);
    expect(fakeDb.queries[0]!.params).toEqual(
      expect.arrayContaining([DOC_ID, ids.student, "uploaded"]),
    );
  });

  it("returns a signed url for the student's uploaded document", async () => {
    fakeDb.queue({ documentKey: row().documentKey, documentName: "cv.png" });

    const { url } = await documentsService.getDownloadUrlForStudent(
      ids.student,
      DOC_ID,
    );

    expect(url).toContain(
      `/private/students/${ids.student}/documents/cv-x.png`,
    );
    expect(url).toMatch(/X-Amz-Signature=/);
    expect(s3Mock.calls()).toHaveLength(0);
  });
});

describe("softDeleteByIdForStudent", () => {
  it("only matches a document the student uploaded themselves", async () => {
    fakeDb.queue([row({ deletedAt: new Date(1) })]);

    const result = await documentsService.softDeleteByIdForStudent(
      ids.student,
      DOC_ID,
    );

    expect(result).not.toHaveProperty("documentKey");
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/"documents"\."student_id" = \$\d+/);
    expect(update!.sql).toMatch(/"documents"\."uploaded_by_id" = \$\d+/);
    expect(update!.params.filter((p) => p === ids.student)).toHaveLength(2);
  });

  it("404s for a consultant-placed or foreign document", async () => {
    const err = await rejection(
      documentsService.softDeleteByIdForStudent(ids.student, DOC_ID),
    );
    expect(err.status).toBe(404);
    expect(err.message).toBe("Document not found.");
  });
});

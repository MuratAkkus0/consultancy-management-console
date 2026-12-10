// Documents API (/api/v1/documents): role guards, consultant assignment
// scoping, validation and the 404 paths. The database is the SQL-recording
// fake (src/test/fake-db.ts); S3 is aws-sdk-client-mock, so nothing leaves the
// process. Presigned POST/GET URLs are signed locally and never call S3.
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  NotFound,
  S3Client,
} from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);

const notify = vi.hoisted(() => ({
  uploaded: vi.fn(),
  reviewed: vi.fn(),
}));
vi.mock("./documents.notifications.js", () => ({
  notifyDocumentUploaded: notify.uploaded,
  notifyDocumentReviewed: notify.reviewed,
}));

import { fakeDb } from "../../test/fake-db.js";
import { ids, signInAs, signOut } from "../../test/auth-session.js";
import { URL_TTL_SECONDS } from "../../lib/storage.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

const s3Mock = mockClient(S3Client);

const DOC_ID = "00000000-0000-4000-8000-0000000000d1";
const TYPE_ID = "00000000-0000-4000-8000-0000000000f1";
const KEY = `private/students/${ids.student}/documents/passport-abc.pdf`;

const docRow = (over: Record<string, unknown> = {}) => ({
  id: DOC_ID,
  studentId: ids.student,
  uploadedById: ids.student,
  documentTypeId: TYPE_ID,
  status: "uploaded",
  reviewStatus: "pending",
  documentName: "passport.pdf",
  documentKey: KEY,
  mimeType: "application/pdf",
  sizeBytes: 2048,
  createdAt: new Date(0).toISOString(),
  updatedAt: new Date(0).toISOString(),
  deletedAt: null,
  ...over,
});

const validUpload = {
  studentId: ids.student,
  documentName: "passport.pdf",
  documentTypeId: TYPE_ID,
  mimeType: "application/pdf",
  sizeBytes: 2048,
};

// Every consultant-scoped statement must carry the assignment subquery with
// the session's consultant id bound, never a client-chosen id.
const expectConsultantScope = (q: { sql: string; params: unknown[] }) => {
  expect(q.sql).toMatch(
    /in \(select "student_id" from "consultant_assignments" where \("consultant_assignments"\."consultant_id" = \$\d+ and "consultant_assignments"\."deleted_at" is null\)\)/,
  );
  expect(q.params).toContain(ids.consultant);
};

beforeEach(() => {
  fakeDb.reset();
  signOut();
  s3Mock.reset();
  notify.uploaded.mockClear();
  notify.reviewed.mockClear();
});

describe("POST /api/v1/documents", () => {
  const post = () => request(server).post("/api/v1/documents");

  it("401 without a session", async () => {
    const res = await post().send(validUpload);
    expect(res.status).toBe(401);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each(["student", "superuser"])("403 for role %s", async (role) => {
    signInAs(role);
    const res = await post().send(validUpload);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each([
    ["a disallowed mime type", { mimeType: "text/html" }],
    ["a file over 10 MB", { sizeBytes: 10 * 1024 * 1024 + 1 }],
    ["an empty file", { sizeBytes: 0 }],
    ["a fractional size", { sizeBytes: 1.5 }],
    ["a blank name", { documentName: "   " }],
    ["a name over 255 chars", { documentName: "a".repeat(256) }],
    ["a non-uuid documentTypeId", { documentTypeId: "passport" }],
    ["a non-uuid studentId", { studentId: "s1" }],
    ["a missing studentId", { studentId: undefined }],
  ])("400 on %s", async (_label, over) => {
    signInAs("consultant");
    const res = await post().send({ ...validUpload, ...over });
    expect(res.status).toBe(400);
    expect(res.body.errors).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ field: Object.keys(over)[0] }),
      ]),
    );
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("accepts exactly 10 MB", async () => {
    signInAs("admin");
    fakeDb.queue({ id: ids.student }, { id: TYPE_ID, code: "passport" }, [
      docRow({ status: "pending", sizeBytes: 10 * 1024 * 1024 }),
    ]);
    const res = await post().send({
      ...validUpload,
      sizeBytes: 10 * 1024 * 1024,
    });
    expect(res.status).toBe(201);
  });

  it("consultant gets 404 for a student not assigned to them and writes nothing", async () => {
    signInAs("consultant");

    const res = await post().send(validUpload);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Student not found.");
    const [lookup] = fakeDb.queries;
    expect(lookup!.sql).toMatch(/from "consultant_assignments"/);
    expect(lookup!.params).toEqual(
      expect.arrayContaining([ids.consultant, ids.student]),
    );
    expect(fakeDb.queries).toHaveLength(1);
    expect(fakeDb.writes).toHaveLength(0);
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it("consultant gets 404 for an unknown or retired document type", async () => {
    signInAs("consultant");
    fakeDb.queue({ studentId: ids.student });

    const res = await post().send(validUpload);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Document type not found.");
    const typeLookup = fakeDb.queries[1]!;
    expect(typeLookup.sql).toMatch(/from "document_types"/);
    expect(typeLookup.sql).toMatch(/"deleted_at" is null/);
    expect(typeLookup.params).toContain(TYPE_ID);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("consultant creates a pending document under the student's key prefix", async () => {
    signInAs("consultant");
    fakeDb.queue(
      { studentId: ids.student },
      { id: TYPE_ID, code: "passport" },
      [docRow({ status: "pending", uploadedById: ids.consultant })],
    );

    const res = await post().send(validUpload);

    expect(res.status).toBe(201);
    expect(res.body.document).toEqual(
      expect.objectContaining({ id: DOC_ID, status: "pending" }),
    );
    expect(res.body.document).not.toHaveProperty("documentKey");
    expect(res.body.upload.url).toMatch(/ci-bucket/);
    expect(res.body.upload.fields.key).toMatch(
      new RegExp(
        `^private/students/${ids.student}/documents/passport-[0-9a-f-]{36}\\.pdf$`,
      ),
    );
    expect(res.body.upload.fields["Content-Type"]).toBe("application/pdf");

    const [insert] = fakeDb.writes;
    expect(fakeDb.writes).toHaveLength(1);
    expect(insert!.sql).toMatch(/^insert into "documents"/);
    // Student owns the file, the consultant is recorded as uploader.
    expect(insert!.params).toEqual(
      expect.arrayContaining([
        ids.student,
        ids.consultant,
        res.body.upload.fields.key,
        "passport.pdf",
      ]),
    );
    // Signing is local; S3 is not contacted on create.
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it.each([
    ["image/jpeg", "jpg"],
    ["image/png", "png"],
  ])("derives the key extension from %s", async (mimeType, ext) => {
    signInAs("consultant");
    fakeDb.queue({ studentId: ids.student }, { id: TYPE_ID, code: "diploma" }, [
      docRow({ status: "pending", mimeType }),
    ]);

    const res = await post().send({ ...validUpload, mimeType });

    expect(res.status).toBe(201);
    expect(res.body.upload.fields.key).toMatch(
      new RegExp(`/documents/diploma-[0-9a-f-]{36}\\.${ext}$`),
    );
  });

  it("admin gets 404 for an unknown, non-student or deleted user", async () => {
    signInAs("admin");

    const res = await post().send(validUpload);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Student not found.");
    const [lookup] = fakeDb.queries;
    expect(lookup!.sql).toMatch(/from "users"/);
    expect(lookup!.params).toEqual(
      expect.arrayContaining([
        ids.student,
        "student",
        "deleted",
        "soft_deleted",
      ]),
    );
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("admin uploads for any existing student without an assignment check", async () => {
    signInAs("admin");
    fakeDb.queue({ id: ids.student }, { id: TYPE_ID, code: "passport" }, [
      docRow({ status: "pending", uploadedById: ids.admin }),
    ]);

    const res = await post().send(validUpload);

    expect(res.status).toBe(201);
    expect(fakeDb.find(/consultant_assignments/)).toHaveLength(0);
    expect(fakeDb.writes[0]!.params).toEqual(
      expect.arrayContaining([ids.student, ids.admin]),
    );
  });
});

describe("POST /api/v1/documents/:id/confirm", () => {
  const confirm = (id = DOC_ID) =>
    request(server).post(`/api/v1/documents/${id}/confirm`);

  it("401 without a session", async () => {
    expect((await confirm()).status).toBe(401);
  });

  it("403 for a student", async () => {
    signInAs("student");
    const res = await confirm();
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    expect((await confirm("d1")).status).toBe(400);
  });

  it("consultant gets 404 outside their assignments, without touching S3", async () => {
    signInAs("consultant");

    const res = await confirm();

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Document not found.");
    const [lookup] = fakeDb.queries;
    expectConsultantScope(lookup!);
    expect(lookup!.params).toContain(DOC_ID);
    expect(fakeDb.writes).toHaveLength(0);
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it("consultant confirms a verified upload within their scope", async () => {
    signInAs("consultant");
    s3Mock.on(HeadObjectCommand).resolves({
      ContentLength: 2048,
      ContentType: "application/pdf",
      ServerSideEncryption: "AES256",
    });
    const updated = docRow({ uploadedById: ids.consultant });
    fakeDb.queue(docRow({ status: "pending" }), [updated]);

    const res = await confirm();

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("uploaded");
    expect(res.body).not.toHaveProperty("documentKey");
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "documents" set "status" = \$1/);
    expectConsultantScope(update!);
    expect(update!.params).toEqual(
      expect.arrayContaining(["uploaded", DOC_ID, "pending"]),
    );
    expect(notify.uploaded).toHaveBeenCalledExactlyOnceWith(updated);
    const heads = s3Mock.commandCalls(HeadObjectCommand);
    expect(heads).toHaveLength(1);
    expect(heads[0]!.args[0].input).toEqual(
      expect.objectContaining({ Bucket: "ci-bucket", Key: KEY }),
    );
  });

  it("admin lookup is by id only", async () => {
    signInAs("admin");
    const res = await confirm();
    expect(res.status).toBe(404);
    expect(fakeDb.queries[0]!.sql).not.toMatch(/consultant_assignments/);
    expect(fakeDb.queries[0]!.params).toEqual([DOC_ID, 1]);
  });

  it("409 when the object is not in S3 yet; nothing is written", async () => {
    signInAs("admin");
    s3Mock
      .on(HeadObjectCommand)
      .rejects(new NotFound({ message: "NotFound", $metadata: {} }));
    fakeDb.queue(docRow({ status: "pending" }));

    const res = await confirm();

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("The file has not been uploaded yet.");
    expect(fakeDb.writes).toHaveLength(0);
    expect(notify.uploaded).not.toHaveBeenCalled();
  });

  it("500 (not 409) when S3 fails for another reason", async () => {
    signInAs("admin");
    s3Mock.on(HeadObjectCommand).rejects(new Error("AccessDenied"));
    fakeDb.queue(docRow({ status: "pending" }));

    const res = await confirm();

    expect(res.status).toBe(500);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("is idempotent for an already uploaded document", async () => {
    signInAs("admin");
    fakeDb.queue(docRow());

    const res = await confirm();

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("uploaded");
    expect(res.body).not.toHaveProperty("documentKey");
    expect(s3Mock.calls()).toHaveLength(0);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("reports uploaded without notifying when a concurrent confirm won", async () => {
    signInAs("admin");
    s3Mock.on(HeadObjectCommand).resolves({
      ContentLength: 2048,
      ContentType: "application/pdf",
      ServerSideEncryption: "aws:kms",
    });
    // Read (pending), UPDATE matches 0 rows, re-read finds it uploaded.
    fakeDb.queue(
      docRow({ status: "pending" }),
      [],
      docRow({ status: "uploaded" }),
    );

    const res = await confirm();

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("uploaded");
    expect(res.body).not.toHaveProperty("documentKey");
    expect(notify.uploaded).not.toHaveBeenCalled();
  });

  it("422 on a mismatching object: soft-deletes the row and removes the object", async () => {
    signInAs("admin");
    s3Mock.on(HeadObjectCommand).resolves({
      ContentLength: 2048,
      ContentType: "image/png",
      ServerSideEncryption: "AES256",
    });
    s3Mock.on(DeleteObjectCommand).resolves({});
    fakeDb.queue(docRow({ status: "pending" }));

    const res = await confirm();

    expect(res.status).toBe(422);
    const [softDelete, queued] = fakeDb.writes;
    expect(fakeDb.writes).toHaveLength(2);
    expect(softDelete!.sql).toMatch(
      /^update "documents" set .*"deleted_at" = \$\d+/,
    );
    expect(softDelete!.params).toEqual(
      expect.arrayContaining([DOC_ID, "pending"]),
    );
    // Also queued for after the POST policy expires (AKK-178 F3).
    expect(queued!.sql).toMatch(/^insert into "s3_deletion_queues"/);
    expect(queued!.params).toContain(KEY);
    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(1);
    expect(notify.uploaded).not.toHaveBeenCalled();
  });
});

describe("GET /api/v1/documents", () => {
  const list = (query: string) =>
    request(server).get(`/api/v1/documents${query}`);

  it("401 without a session", async () => {
    expect((await list(`?studentId=${ids.student}`)).status).toBe(401);
  });

  it("403 for a student", async () => {
    signInAs("student");
    const res = await list(`?studentId=${ids.student}`);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each([
    ["a missing studentId", ""],
    ["a non-uuid studentId", "?studentId=abc"],
    ["a non-uuid documentTypeId", `?studentId=${ids.student}&documentTypeId=x`],
    ["a limit above the maximum", `?studentId=${ids.student}&limit=500`],
    ["page 0", `?studentId=${ids.student}&page=0`],
  ])("400 on %s", async (_label, query) => {
    signInAs("admin");
    const res = await list(query);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("admin sees every live document of the student, pending ones included", async () => {
    signInAs("admin");
    const rows = [docRow(), docRow({ status: "pending" })];
    fakeDb.queue(rows, 9);

    const res = await list(
      `?studentId=${ids.student}&documentTypeId=${TYPE_ID}&page=2&limit=2`,
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: rows,
      pagination: { page: 2, limit: 2, total: 9 },
    });
    const [rowsQuery, count] = fakeDb.queries;
    expect(rowsQuery!.params).toEqual(
      expect.arrayContaining([ids.student, TYPE_ID, 2]),
    );
    // documentKey is never selected for list responses.
    expect(rowsQuery!.sql).not.toMatch(/"document_key"/);
    expect(rowsQuery!.params).not.toContain("uploaded");
    expect(rowsQuery!.sql).not.toMatch(/consultant_assignments/);
    expect(count!.sql).toMatch(/count\(\*\)/);
    expect(count!.params).toEqual([ids.student, TYPE_ID]);
  });

  it("consultant sees only uploaded documents of assigned students", async () => {
    signInAs("consultant");
    fakeDb.queue([docRow()], 1);

    const res = await list(`?studentId=${ids.otherStudent}`);

    expect(res.status).toBe(200);
    expect(res.body.pagination).toEqual({ page: 1, limit: 20, total: 1 });
    const [rowsQuery, count] = fakeDb.queries;
    for (const q of [rowsQuery!, count!]) {
      expectConsultantScope(q);
      expect(q.params).toEqual(
        expect.arrayContaining([ids.otherStudent, "uploaded"]),
      );
    }
    expect(count!.params).not.toContain(TYPE_ID);
  });

  it("consultant can filter by document type", async () => {
    signInAs("consultant");
    fakeDb.queue([], 0);

    const res = await list(
      `?studentId=${ids.student}&documentTypeId=${TYPE_ID}`,
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [],
      pagination: { page: 1, limit: 20, total: 0 },
    });
    expect(fakeDb.queries[1]!.params).toEqual([
      ids.student,
      "uploaded",
      ids.consultant,
      TYPE_ID,
    ]);
  });
});

describe("GET /api/v1/documents/:id/download-url", () => {
  const download = (id = DOC_ID) =>
    request(server).get(`/api/v1/documents/${id}/download-url`);

  it("401 without a session", async () => {
    expect((await download()).status).toBe(401);
  });

  it("403 for a student", async () => {
    signInAs("student");
    const res = await download();
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    expect((await download("nope")).status).toBe(400);
  });

  it("admin gets 404 for an unknown or not yet uploaded document", async () => {
    signInAs("admin");
    const res = await download();
    expect(res.status).toBe(404);
    const [q] = fakeDb.queries;
    expect(q!.params).toEqual(expect.arrayContaining([DOC_ID, "uploaded"]));
    expect(q!.sql).not.toMatch(/consultant_assignments/);
  });

  it("admin gets a locally signed, short-lived GET url", async () => {
    signInAs("admin");
    fakeDb.queue({ documentKey: KEY, documentName: "passport.pdf" });

    const res = await download();

    expect(res.status).toBe(200);
    const url = new URL(res.body.url as string);
    expect(url.pathname).toContain(
      `/private/students/${ids.student}/documents/passport-abc.pdf`,
    );
    expect(url.searchParams.get("X-Amz-Expires")).toBe(String(URL_TTL_SECONDS));
    expect(url.searchParams.get("response-content-disposition")).toMatch(
      /^inline; filename="?passport\.pdf"?$/,
    );
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it("consultant gets 404 outside their assignments", async () => {
    signInAs("consultant");
    const res = await download();
    expect(res.status).toBe(404);
    const [q] = fakeDb.queries;
    expectConsultantScope(q!);
    expect(q!.params).toEqual(expect.arrayContaining([DOC_ID, "uploaded"]));
  });

  it("consultant gets a url for an assigned student's document", async () => {
    signInAs("consultant");
    fakeDb.queue({ documentKey: KEY, documentName: "passport.pdf" });

    const res = await download();

    expect(res.status).toBe(200);
    expect(res.body.url).toMatch(/X-Amz-Signature=/);
    expectConsultantScope(fakeDb.queries[0]!);
  });
});

describe("PATCH /api/v1/documents/:id/review", () => {
  const review = (body: unknown, id = DOC_ID) =>
    request(server)
      .patch(`/api/v1/documents/${id}/review`)
      .send(body as object);

  it("401 without a session", async () => {
    expect((await review({ reviewStatus: "accepted" })).status).toBe(401);
  });

  it("403 for a student", async () => {
    signInAs("student");
    const res = await review({ reviewStatus: "accepted" });
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each([
    ["moving back to pending", { reviewStatus: "pending" }],
    ["an unknown status", { reviewStatus: "approved" }],
    ["a missing status", {}],
  ])("400 on %s", async (_label, body) => {
    signInAs("admin");
    const res = await review(body);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    expect((await review({ reviewStatus: "accepted" }, "x")).status).toBe(400);
  });

  it("admin gets 404 for an unknown, pending or deleted document", async () => {
    signInAs("admin");

    const res = await review({ reviewStatus: "accepted" });

    expect(res.status).toBe(404);
    const [lock] = fakeDb.queries;
    expect(lock!.sql).toMatch(/for update$/);
    expect(lock!.sql).toMatch(/"deleted_at" is null/);
    expect(lock!.params).toEqual([DOC_ID, "uploaded"]);
    expect(fakeDb.writes).toHaveLength(0);
    expect(notify.reviewed).not.toHaveBeenCalled();
  });

  it("admin accepts a document and the student is notified", async () => {
    signInAs("admin");
    const updated = docRow({ reviewStatus: "accepted" });
    fakeDb.queue([docRow()], [updated]);

    const res = await review({ reviewStatus: "accepted" });

    expect(res.status).toBe(200);
    expect(res.body.reviewStatus).toBe("accepted");
    expect(res.body).not.toHaveProperty("documentKey");
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "documents" set "review_status"/);
    expect(update!.params).toEqual(
      expect.arrayContaining(["accepted", DOC_ID]),
    );
    expect(notify.reviewed).toHaveBeenCalledExactlyOnceWith(
      ids.admin,
      updated,
      "accepted",
    );
  });

  it("re-sending the current status writes and notifies nothing", async () => {
    signInAs("admin");
    fakeDb.queue([docRow({ reviewStatus: "rejected" })]);

    const res = await review({ reviewStatus: "rejected" });

    expect(res.status).toBe(200);
    expect(res.body.reviewStatus).toBe("rejected");
    expect(fakeDb.writes).toHaveLength(0);
    expect(notify.reviewed).not.toHaveBeenCalled();
  });

  it("consultant gets 404 outside their assignments", async () => {
    signInAs("consultant");

    const res = await review({ reviewStatus: "rejected" });

    expect(res.status).toBe(404);
    expectConsultantScope(fakeDb.queries[0]!);
    expect(fakeDb.writes).toHaveLength(0);
    expect(notify.reviewed).not.toHaveBeenCalled();
  });

  it("consultant rejects an assigned student's document", async () => {
    signInAs("consultant");
    const updated = docRow({ reviewStatus: "rejected" });
    fakeDb.queue([docRow()], [updated]);

    const res = await review({ reviewStatus: "rejected" });

    expect(res.status).toBe(200);
    expectConsultantScope(fakeDb.queries[0]!);
    expect(fakeDb.queries[0]!.params).toEqual(
      expect.arrayContaining([DOC_ID, "uploaded"]),
    );
    expect(notify.reviewed).toHaveBeenCalledExactlyOnceWith(
      ids.consultant,
      updated,
      "rejected",
    );
  });
});

describe("DELETE /api/v1/documents/:id", () => {
  const remove = (id = DOC_ID) =>
    request(server).delete(`/api/v1/documents/${id}`);

  it("401 without a session", async () => {
    expect((await remove()).status).toBe(401);
  });

  it("403 for a student", async () => {
    signInAs("student");
    const res = await remove();
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    expect((await remove("1")).status).toBe(400);
  });

  it("admin soft-deletes any live document and keeps the S3 object", async () => {
    signInAs("admin");
    fakeDb.queue([docRow({ deletedAt: new Date(1).toISOString() })]);

    const res = await remove();

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(DOC_ID);
    expect(res.body).not.toHaveProperty("documentKey");
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(
      /^update "documents" set .*"deleted_at" = \$\d+/,
    );
    expect(update!.sql).toMatch(/"documents"\."deleted_at" is null/);
    expect(update!.params).toContain(DOC_ID);
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it("admin gets 404 for an unknown or already deleted document", async () => {
    signInAs("admin");
    const res = await remove();
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Document not found.");
  });

  // AKK-200: a consultant may soft-delete only a live document they uploaded
  // themselves, for a student currently assigned to them. The WHERE must bind
  // uploaded_by_id to the session's consultant id (never a column comparison
  // or a client-chosen id), so student-, admin- and previous-consultant
  // uploads never match.
  const expectUploaderPinnedToConsultant = (q: {
    sql: string;
    params: unknown[];
  }) => {
    const match = /"documents"\."uploaded_by_id" = \$(\d+)/.exec(q.sql);
    expect(match).not.toBeNull();
    expect(q.params[Number(match![1]) - 1]).toBe(ids.consultant);
    expect(q.sql).not.toMatch(/"uploaded_by_id" <>/);
    expect(q.sql).toMatch(/"documents"\."deleted_at" is null/);
  };

  it("consultant soft-deletes their own upload for an assigned student", async () => {
    signInAs("consultant");
    fakeDb.queue([docRow({ uploadedById: ids.consultant })]);

    const res = await remove();

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(DOC_ID);
    const [update] = fakeDb.writes;
    expectConsultantScope(update!);
    expectUploaderPinnedToConsultant(update!);
    expect(update!.params).toContain(DOC_ID);
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it("consultant gets 404 when nothing in scope matches", async () => {
    signInAs("consultant");
    const res = await remove();
    expect(res.status).toBe(404);
    expect(s3Mock.calls()).toHaveLength(0);
  });

  // The fake DB returns no row because the pinned WHERE cannot match a row
  // uploaded by someone else; the route must answer the same 404 as an
  // unknown id and the statement must not name the other uploader.
  it.each([
    ["the student's own upload", ids.student],
    ["an admin-uploaded document", ids.admin],
    ["a document another (previous) consultant uploaded", ids.otherConsultant],
  ])(
    "consultant cannot soft-delete %s (404, uploader pinned to caller)",
    async (_label, uploader) => {
      signInAs("consultant");

      const res = await remove();

      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Document not found.");
      const [update] = fakeDb.writes;
      expectConsultantScope(update!);
      expectUploaderPinnedToConsultant(update!);
      expect(update!.params).not.toContain(uploader);
      expect(s3Mock.calls()).toHaveLength(0);
    },
  );
});

describe("DELETE /api/v1/documents/:id/permanent", () => {
  const purge = (id = DOC_ID) =>
    request(server).delete(`/api/v1/documents/${id}/permanent`);

  it("401 without a session", async () => {
    expect((await purge()).status).toBe(401);
  });

  it.each(["consultant", "student"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await purge();
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    expect((await purge("1")).status).toBe(400);
  });

  it("404 for an unknown document and S3 is left alone", async () => {
    signInAs("admin");
    const res = await purge();
    expect(res.status).toBe(404);
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it("deletes the row first, then the S3 object", async () => {
    signInAs("admin");
    s3Mock.on(DeleteObjectCommand).resolves({});
    fakeDb.queue([docRow()]);

    const res = await purge();

    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("documentKey");
    const [del] = fakeDb.writes;
    expect(del!.sql).toMatch(
      /^delete from "documents" where "documents"\."id" = \$1/,
    );
    expect(del!.params).toEqual([DOC_ID]);
    const deletes = s3Mock.commandCalls(DeleteObjectCommand);
    expect(deletes).toHaveLength(1);
    expect(deletes[0]!.args[0].input).toEqual({
      Bucket: "ci-bucket",
      Key: KEY,
    });
  });

  // AKK-201: the row is already gone when S3 fails, so the delete answers
  // 200 and the key goes to the s3_deletion_queues worker for retry. The S3
  // error is logged, not returned.
  it("hard delete answers 200 and queues the S3 key when S3 fails", async () => {
    signInAs("admin");
    s3Mock.on(DeleteObjectCommand).rejects(new Error("SlowDown"));
    fakeDb.queue([docRow()]);

    const res = await purge();

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(DOC_ID);
    expect(JSON.stringify(res.body)).not.toContain("SlowDown");
    const queued = fakeDb.find(/^insert into "s3_deletion_queues"/);
    expect(queued).toHaveLength(1);
    expect(queued[0]!.params).toContain(KEY);
    expect(queued[0]!.sql).toMatch(/on conflict \("object_key","bucket"\) do nothing/);
  });

  it("hard delete still answers 200 when queueing the failed S3 key fails too", async () => {
    signInAs("admin");
    s3Mock.on(DeleteObjectCommand).rejects(new Error("SlowDown"));
    fakeDb.queue([docRow()]);
    fakeDb.on(/^insert into "s3_deletion_queues"/, new Error("db down"));

    const res = await purge();

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(DOC_ID);
  });

  it("a successful S3 delete queues nothing", async () => {
    signInAs("admin");
    s3Mock.on(DeleteObjectCommand).resolves({});
    fakeDb.queue([docRow()]);

    expect((await purge()).status).toBe(200);
    expect(fakeDb.find(/s3_deletion_queues/)).toHaveLength(0);
  });
});

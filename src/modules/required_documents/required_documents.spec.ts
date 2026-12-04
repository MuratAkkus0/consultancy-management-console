// Required documents API (/api/v1/required-documents): admin acts on any
// student, a consultant only on students actively assigned to them.
// Database: SQL-recording fake; the push notification is mocked.
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as PushNotifications from "../notifications/push.notifications.js";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);

const notifyRequested = vi.hoisted(() => vi.fn());
vi.mock("../notifications/push.notifications.js", async (importOriginal) => ({
  ...(await importOriginal<typeof PushNotifications>()),
  notifyDocumentRequested: notifyRequested,
}));

import { fakeDb } from "../../test/fake-db.js";
import { ids, signInAs, signOut } from "../../test/auth-session.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);
const { requiredDocumentsService } =
  await import("./required_documents.service.js");

const BASE = "/api/v1/required-documents";
const REQ_ID = "00000000-0000-4000-8000-0000000000a1";
const TYPE_A = "00000000-0000-4000-8000-0000000000f1";
const TYPE_B = "00000000-0000-4000-8000-0000000000f2";

const STUDENT_ROW = { id: ids.student };

const body = {
  studentId: ids.student,
  documentTypeId: TYPE_A,
  note: "  Please upload a recent scan  ",
};

const requirement = (over: Record<string, unknown> = {}) => ({
  id: REQ_ID,
  studentId: ids.student,
  documentTypeId: TYPE_A,
  note: "Please upload a recent scan",
  createdAt: new Date(0).toISOString(),
  ...over,
});

const expectConsultantScope = (q: { sql: string; params: unknown[] }) => {
  expect(q.sql).toMatch(
    /in \(select "student_id" from "consultant_assignments" where \("consultant_assignments"\."consultant_id" = \$\d+ and "consultant_assignments"\."deleted_at" is null\)\)/,
  );
  expect(q.params).toContain(ids.consultant);
};

beforeEach(() => {
  fakeDb.reset();
  signOut();
  notifyRequested.mockClear();
});

describe("POST /api/v1/required-documents", () => {
  const create = (data: unknown = body) =>
    request(server)
      .post(BASE)
      .send(data as object);

  it("401 without a session", async () => {
    expect((await create()).status).toBe(401);
  });

  it.each(["student", "superuser"])("403 for role %s", async (role) => {
    signInAs(role);
    const res = await create();
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each([
    ["a non-uuid studentId", { ...body, studentId: "s1" }],
    ["a missing documentTypeId", { studentId: ids.student }],
    ["a note over 500 chars", { ...body, note: "a".repeat(501) }],
  ])("400 on %s", async (_label, data) => {
    signInAs("admin");
    const res = await create(data);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("admin gets 404 for an unknown or retired document type", async () => {
    signInAs("admin");
    fakeDb.queue(STUDENT_ROW);

    const res = await create();

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Document type not found.");
    expect(fakeDb.queries[1]!.params).toContain(TYPE_A);
    expect(fakeDb.queries[1]!.sql).toMatch(/"deleted_at" is null/);
    expect(fakeDb.writes).toHaveLength(0);
    expect(notifyRequested).not.toHaveBeenCalled();
  });

  it("admin requires a document and the student is notified", async () => {
    signInAs("admin");
    const created = requirement();
    fakeDb.queue(STUDENT_ROW, { id: TYPE_A }, [created]);

    const res = await create();

    expect(res.status).toBe(201);
    expect(res.body).toEqual(created);
    expect(fakeDb.find(/consultant_assignments/)).toHaveLength(0);
    const [insert] = fakeDb.writes;
    expect(insert!.sql).toMatch(/^insert into "student_required_documents"/);
    expect(insert!.params).toEqual(
      expect.arrayContaining([
        ids.student,
        TYPE_A,
        ids.admin,
        "Please upload a recent scan",
      ]),
    );
    expect(notifyRequested).toHaveBeenCalledExactlyOnceWith(created);
  });

  it("409 when the type is already required for the student", async () => {
    signInAs("admin");
    fakeDb.queue(
      STUDENT_ROW,
      { id: TYPE_A },
      Object.assign(new Error("dup"), { code: "23505" }),
    );

    const res = await create();

    expect(res.status).toBe(409);
    expect(res.body.error).toBe(
      "This document is already required for the student.",
    );
    expect(notifyRequested).not.toHaveBeenCalled();
  });

  it("other database errors stay a 500", async () => {
    signInAs("admin");
    fakeDb.queue(STUDENT_ROW, { id: TYPE_A }, new Error("connection lost"));
    expect((await create()).status).toBe(500);
  });

  // AKK-201: the admin path checks that studentId is a live student before
  // inserting, so an unknown id no longer surfaces as an FK 500.
  it("admin gets 404 (not an FK 500) for an unknown studentId", async () => {
    signInAs("admin");
    fakeDb.on(/from "document_types"/, { id: TYPE_A });
    fakeDb.on(
      /^insert into "student_required_documents"/,
      Object.assign(new Error("fk"), { code: "23503" }),
    );

    const res = await create();

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Student not found.");
    expect(fakeDb.writes).toHaveLength(0);
    expect(notifyRequested).not.toHaveBeenCalled();
  });

  // The users lookup itself filters role and status, so a consultant's id or
  // a (soft-)deleted student's id matches no row, exactly like an unknown id.
  it.each([
    ["an unknown user", "00000000-0000-4000-8000-0000000000e1"],
    ["a consultant", ids.consultant],
    ["a deleted user", "00000000-0000-4000-8000-0000000000e2"],
  ])(
    "admin gets 404 and no notification when studentId is %s",
    async (_label, studentId) => {
      signInAs("admin");
      fakeDb.on(/from "document_types"/, { id: TYPE_A });

      const res = await create({ ...body, studentId });

      expect(res.status).toBe(404);
      expect(res.body.error).toBe("Student not found.");
      const [lookup] = fakeDb.queries;
      expect(lookup!.sql).toMatch(/from "users"/);
      expect(lookup!.sql).toMatch(/"users"\."role" = \$\d+/);
      expect(lookup!.sql).toMatch(/"users"\."status" <> \$\d+/);
      expect(lookup!.params).toEqual(
        expect.arrayContaining([
          studentId,
          "student",
          "deleted",
          "soft_deleted",
        ]),
      );
      expect(fakeDb.writes).toHaveLength(0);
      expect(notifyRequested).not.toHaveBeenCalled();
    },
  );

  it("consultant is refused for a student not assigned to them", async () => {
    signInAs("consultant");

    const res = await create();

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Student is not assigned to you.");
    const [lookup] = fakeDb.queries;
    expect(lookup!.sql).toMatch(/from "consultant_assignments"/);
    expect(lookup!.sql).toMatch(/"deleted_at" is null/);
    expect(lookup!.params).toEqual(
      expect.arrayContaining([ids.consultant, ids.student]),
    );
    expect(fakeDb.queries).toHaveLength(1);
    expect(fakeDb.writes).toHaveLength(0);
    expect(notifyRequested).not.toHaveBeenCalled();
  });

  it("consultant gets 404 for a retired type even when assigned", async () => {
    signInAs("consultant");
    fakeDb.queue({ id: "assignment" });

    const res = await create();

    expect(res.status).toBe(404);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("consultant requires a document from an assigned student", async () => {
    signInAs("consultant");
    fakeDb.queue({ id: "assignment" }, { id: TYPE_A }, [requirement()]);

    const res = await create({
      studentId: ids.student,
      documentTypeId: TYPE_A,
    });

    expect(res.status).toBe(201);
    expect(fakeDb.writes[0]!.params).toEqual(
      expect.arrayContaining([ids.student, TYPE_A, ids.consultant]),
    );
    expect(notifyRequested).toHaveBeenCalledOnce();
  });
});

describe("GET /api/v1/required-documents", () => {
  const list = (query = `?studentId=${ids.student}`) =>
    request(server).get(`${BASE}${query}`);

  it("401 without a session", async () => {
    expect((await list()).status).toBe(401);
  });

  it("403 for a student", async () => {
    signInAs("student");
    expect((await list()).status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each([
    ["a missing studentId", ""],
    ["a non-uuid studentId", "?studentId=abc"],
  ])("400 on %s", async (_label, query) => {
    signInAs("admin");
    expect((await list(query)).status).toBe(400);
  });

  it("admin gets requirements with fulfillment from uploaded documents", async () => {
    signInAs("admin");
    const a = requirement({
      documentType: { id: TYPE_A, code: "passport", name: "Passport" },
    });
    const b = requirement({
      id: "r2",
      documentTypeId: TYPE_B,
      documentType: { id: TYPE_B, code: "visa", name: "Visa" },
    });
    fakeDb.on(/from "student_required_documents"/, [a, b]);
    fakeDb.on(/from "documents"/, [{ documentTypeId: TYPE_A }]);

    const res = await list();

    expect(res.status).toBe(200);
    expect(res.body).toEqual([
      { ...a, fulfilled: true },
      { ...b, fulfilled: false },
    ]);
    const [required] = fakeDb.find(/from "student_required_documents"/);
    expect(required!.params).toContain(ids.student);
    const [uploaded] = fakeDb.find(/from "documents"/);
    // Pending or deleted uploads never fulfil a requirement.
    expect(uploaded!.sql).toMatch(/"documents"\."deleted_at" is null/);
    expect(uploaded!.params).toEqual([ids.student, "uploaded"]);
    expect(fakeDb.find(/consultant_assignments/)).toHaveLength(0);
  });

  it("consultant is refused for an unassigned student before any data is read", async () => {
    signInAs("consultant");

    const res = await list(`?studentId=${ids.otherStudent}`);

    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(1);
    expect(fakeDb.queries[0]!.params).toEqual(
      expect.arrayContaining([ids.consultant, ids.otherStudent]),
    );
  });

  it("consultant lists an assigned student's requirements", async () => {
    signInAs("consultant");
    fakeDb.once(/from "consultant_assignments"/, { id: "assignment" });
    fakeDb.on(/from "student_required_documents"/, [requirement()]);

    const res = await list();

    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ ...requirement(), fulfilled: false }]);
  });
});

describe("DELETE /api/v1/required-documents/:id", () => {
  const remove = (id = REQ_ID) => request(server).delete(`${BASE}/${id}`);

  it("401 without a session", async () => {
    expect((await remove()).status).toBe(401);
  });

  it("403 for a student", async () => {
    signInAs("student");
    expect((await remove()).status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    expect((await remove("r1")).status).toBe(400);
  });

  it("admin removes any requirement", async () => {
    signInAs("admin");
    fakeDb.queue([requirement()]);

    const res = await remove();

    expect(res.status).toBe(200);
    expect(res.body.id).toBe(REQ_ID);
    const [del] = fakeDb.writes;
    expect(del!.sql).toMatch(/^delete from "student_required_documents"/);
    expect(del!.params).toEqual([REQ_ID]);
  });

  it("admin gets 404 for an unknown requirement", async () => {
    signInAs("admin");
    const res = await remove();
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Required document not found.");
  });

  it("consultant delete is scoped to assigned students", async () => {
    signInAs("consultant");
    fakeDb.queue([requirement()]);

    const res = await remove();

    expect(res.status).toBe(200);
    const [del] = fakeDb.writes;
    expectConsultantScope(del!);
    expect(del!.params).toContain(REQ_ID);
  });

  it("consultant gets 404 for another consultant's student", async () => {
    signInAs("consultant");
    const res = await remove();
    expect(res.status).toBe(404);
    expectConsultantScope(fakeDb.writes[0]!);
  });
});

describe("requiredDocumentsService.listForStudent (/me)", () => {
  it("reads only the given student's requirements and uploads", async () => {
    fakeDb.on(/from "student_required_documents"/, [requirement()]);
    fakeDb.on(/from "documents"/, [{ documentTypeId: TYPE_A }]);

    const result = await requiredDocumentsService.listForStudent(ids.student);

    expect(result).toEqual([{ ...requirement(), fulfilled: true }]);
    // Only the session student's id is bound (the other param is the
    // lateral join's limit 1 for documentType).
    expect(
      fakeDb
        .find(/from "student_required_documents"/)[0]!
        .params.filter((p) => typeof p === "string"),
    ).toEqual([ids.student]);
    expect(fakeDb.find(/from "documents"/)[0]!.params).toEqual([
      ids.student,
      "uploaded",
    ]);
    expect(fakeDb.find(/consultant_assignments/)).toHaveLength(0);
  });
});

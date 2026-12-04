// Assignments API (admin-only): role guards, the assignment transaction
// (capacity/availability checks, application handover), edit/delete 404s.
// The database is the SQL-recording fake (src/test/fake-db.ts).
import type { NextFunction, Request, Response } from "express";
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);

import { fakeDb, type RecordedQuery } from "../../test/fake-db.js";
import { ids, signInAs, signOut } from "../../test/auth-session.js";
import { assignmentsController } from "./assignments.controller.js";
import { assignmentsService } from "./assignments.service.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

const BASE = "/api/v1/assignments";
const asgId = ids.entity;
const byId = `${BASE}/${asgId}`;

const assignment = {
  id: asgId,
  consultantId: ids.consultant,
  studentId: ids.student,
  studentFeedback: null,
  adminNotes: null,
  consultantNotes: [],
};

const uniqueViolation = () =>
  Object.assign(new Error("duplicate key"), { code: "23505" });

beforeEach(() => {
  fakeDb.reset();
  signOut();
  vi.restoreAllMocks();
});

const adminOnly = [
  ["post", BASE],
  ["get", `${BASE}?studentId=${ids.student}`],
  ["get", `${BASE}/all`],
  ["patch", byId],
  ["delete", byId],
  ["delete", `${byId}/permanent`],
] as const;

describe("admin-only guards", () => {
  it.each(adminOnly)("%s %s: 401 without a session", async (method, path) => {
    const res = await request(server)[method](path).send({});
    expect(res.status).toBe(401);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each(
    adminOnly.flatMap(([m, p]) =>
      ["consultant", "student"].map((role) => [m, p, role] as const),
    ),
  )("%s %s: 403 for %s", async (method, path, role) => {
    signInAs(role);
    const res = await request(server)[method](path).send({
      consultantId: ids.consultant,
      studentId: ids.student,
      adminNotes: "x",
    });
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });
});

describe("POST /api/v1/assignments", () => {
  const body = {
    consultantId: ids.consultant,
    studentId: ids.student,
    adminNotes: "  welcome  ",
    consultantNotes: [" first "],
  };

  const isConsultantLookup = (q: RecordedQuery) =>
    q.sql.includes('inner join "consultant_profiles"');
  const isStudentLookup = (q: RecordedQuery) =>
    q.sql.startsWith("select ") &&
    q.sql.includes('from "users" where') &&
    q.params.includes("student");

  it.each([
    ["missing studentId", { consultantId: ids.consultant }],
    ["non-uuid consultantId", { consultantId: "c", studentId: ids.student }],
    ["non-array consultantNotes", { ...body, consultantNotes: "not an array" }],
  ])("400 on %s", async (_label, payload) => {
    signInAs("admin");
    const res = await request(server).post(BASE).send(payload);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("assigns and hands the student's applications over in one transaction", async () => {
    signInAs("admin");
    fakeDb
      .once(isConsultantLookup, [{ maxActiveStudents: 3, isAvailable: true }])
      .once(isStudentLookup, [{ id: ids.student }])
      .once(/count\(\*\)/, 2)
      .once(/^insert into "consultant_assignments"/, [assignment])
      .once(/^update "applications"/, [{ id: "app-1" }]);

    const res = await request(server).post(BASE).send(body);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(assignment);

    const lookup = fakeDb.queries.find(isConsultantLookup)!;
    expect(lookup.sql).toMatch(/for update$/);
    expect(lookup.params).toEqual(
      expect.arrayContaining([ids.consultant, "active"]),
    );
    const studentLookup = fakeDb.queries.find(isStudentLookup)!;
    expect(studentLookup.params).toEqual([ids.student, "active", "student"]);
    const count = fakeDb.find(/count\(\*\)/)[0]!;
    expect(count.sql).toMatch(/"consultant_assignments"/);
    expect(count.params).toEqual([ids.consultant]);

    const [insert, handover] = fakeDb.writes;
    expect(insert!.sql).toMatch(/^insert into "consultant_assignments"/);
    expect(insert!.params).toEqual(
      expect.arrayContaining([ids.consultant, ids.student, "welcome"]),
    );
    expect(handover!.sql).toMatch(/^update "applications"/);
    expect(handover!.params).toEqual(
      expect.arrayContaining([ids.consultant, ids.student]),
    );
    // Future appointments are looked up for the handover as well.
    expect(fakeDb.find(/from "appointments"/)[0]!.params).toEqual(
      expect.arrayContaining([ids.student]),
    );
  });

  it("404 when the consultant is unknown or inactive", async () => {
    signInAs("admin");
    const res = await request(server).post(BASE).send(body);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Consultant not found.");
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("404 when the student is unknown or inactive", async () => {
    signInAs("admin");
    fakeDb.once(isConsultantLookup, [
      { maxActiveStudents: 3, isAvailable: true },
    ]);
    const res = await request(server).post(BASE).send(body);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Student not found.");
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("409 when the consultant is not available", async () => {
    signInAs("admin");
    fakeDb
      .once(isConsultantLookup, [{ maxActiveStudents: 3, isAvailable: false }])
      .once(isStudentLookup, [{ id: ids.student }]);
    const res = await request(server).post(BASE).send(body);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Consultant is not available.");
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("409 when the consultant is at full capacity", async () => {
    signInAs("admin");
    fakeDb
      .once(isConsultantLookup, [{ maxActiveStudents: 2, isAvailable: true }])
      .once(isStudentLookup, [{ id: ids.student }])
      .once(/count\(\*\)/, 2);
    const res = await request(server).post(BASE).send(body);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Consultant is at full capacity.");
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("409 when the student already has an active assignment", async () => {
    signInAs("admin");
    fakeDb
      .once(isConsultantLookup, [{ maxActiveStudents: 3, isAvailable: true }])
      .once(isStudentLookup, [{ id: ids.student }])
      .once(/count\(\*\)/, 0)
      .once(/^insert into "consultant_assignments"/, uniqueViolation());
    const res = await request(server).post(BASE).send(body);
    expect(res.status).toBe(409);
    expect(res.body.error).toBe(
      "Student is already assigned to this consultant.",
    );
    // The handover never ran.
    expect(fakeDb.find(/^update "applications"/)).toHaveLength(0);
  });

  // Regression (fixed in this PR): the controller called next(409) and then
  // fell through to next(err), so the error handler ran twice for one request
  // and the request logger recorded a 500 although the client got 409.
  it("a unique violation forwards exactly one (409) error", async () => {
    vi.spyOn(assignmentsService, "assignStudentToConsultant").mockRejectedValue(
      uniqueViolation(),
    );
    const next = vi.fn();
    const res = { json: vi.fn() } as unknown as Response;

    await assignmentsController.assignStudentToConsultant(
      { body } as Request,
      res,
      next as NextFunction,
    );

    expect(next).toHaveBeenCalledTimes(1);
    expect(next.mock.calls[0]![0]).toMatchObject({ status: 409 });
  });

  it("forwards any other error as-is (500)", async () => {
    signInAs("admin");
    fakeDb.once(isConsultantLookup, new Error("connection reset"));
    const res = await request(server).post(BASE).send(body);
    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Internal server error");
  });
});

describe("GET /api/v1/assignments", () => {
  it("400 without a studentId or consultantId", async () => {
    signInAs("admin");
    const res = await request(server).get(BASE);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 on a non-uuid filter", async () => {
    signInAs("admin");
    const res = await request(server).get(`${BASE}?studentId=abc`);
    expect(res.status).toBe(400);
  });

  it("lists a consultant's students", async () => {
    signInAs("admin");
    const rows = [{ ...assignment, student: { id: ids.student } }];
    fakeDb.queue(rows);

    const res = await request(server).get(
      `${BASE}?consultantId=${ids.consultant}`,
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual(rows);
    const [q] = fakeDb.queries;
    expect(q!.sql).toMatch(
      /where "consultantAssignmentsTable"."consultant_id" = \$\d+$/,
    );
    expect(q!.params).toContain(ids.consultant);
  });

  it("lists a student's consultants", async () => {
    signInAs("admin");
    fakeDb.queue([assignment]);

    const res = await request(server).get(`${BASE}?studentId=${ids.student}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual([assignment]);
    const [q] = fakeDb.queries;
    expect(q!.sql).toMatch(
      /where "consultantAssignmentsTable"."student_id" = \$\d+$/,
    );
    expect(q!.params).toContain(ids.student);
  });

  it("consultantId wins when both filters are sent", async () => {
    signInAs("admin");
    await request(server).get(
      `${BASE}?consultantId=${ids.consultant}&studentId=${ids.student}`,
    );
    const [q] = fakeDb.queries;
    expect(q!.params).toContain(ids.consultant);
    expect(q!.params).not.toContain(ids.student);
  });

  it("surfaces database errors as 500", async () => {
    signInAs("admin");
    fakeDb.queue(new Error("boom"));
    const res = await request(server).get(`${BASE}?studentId=${ids.student}`);
    expect(res.status).toBe(500);
  });
});

describe("GET /api/v1/assignments/all", () => {
  it("lists live assignments with pagination", async () => {
    signInAs("admin");
    const row = {
      id: asgId,
      consultantId: ids.consultant,
      studentId: ids.student,
      createdAt: "2026-01-01T00:00:00.000Z",
    };
    fakeDb.queue([row], 7);

    const res = await request(server).get(`${BASE}/all?page=2&limit=5`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [row],
      pagination: { page: 2, limit: 5, total: 7 },
    });
    const [list, count] = fakeDb.queries;
    expect(list!.sql).toMatch(/"deleted_at" is null/);
    expect(list!.sql).toMatch(/order by .*"created_at" asc, .*"id" asc/);
    expect(list!.params).toEqual(expect.arrayContaining([5, 5]));
    expect(count!.sql).toMatch(/count\(\*\)/);
    expect(count!.sql).toMatch(/"deleted_at" is null/);
  });

  it("defaults to page 1, limit 20", async () => {
    signInAs("admin");
    fakeDb.queue([], 0);
    const res = await request(server).get(`${BASE}/all`);
    expect(res.status).toBe(200);
    expect(res.body.pagination).toEqual({ page: 1, limit: 20, total: 0 });
  });

  it("400 on a limit above 100", async () => {
    signInAs("admin");
    const res = await request(server).get(`${BASE}/all?limit=500`);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("surfaces database errors as 500", async () => {
    signInAs("admin");
    fakeDb.queue(new Error("boom"));
    const res = await request(server).get(`${BASE}/all`);
    expect(res.status).toBe(500);
  });
});

describe("PATCH /api/v1/assignments/:id", () => {
  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server)
      .patch(`${BASE}/x`)
      .send({ adminNotes: "a" });
    expect(res.status).toBe(400);
  });

  it("400 on an empty body", async () => {
    signInAs("admin");
    const res = await request(server).patch(byId).send({});
    expect(res.status).toBe(400);
    expect(res.body.issues[0].message).toBe(
      "At least one field must be provided.",
    );
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("updates the assignment by id", async () => {
    signInAs("admin");
    fakeDb.queue([{ ...assignment, adminNotes: "note" }]);

    const res = await request(server)
      .patch(byId)
      .send({ adminNotes: " note " });

    expect(res.status).toBe(200);
    expect(res.body.adminNotes).toBe("note");
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "consultant_assignments"/);
    expect(update!.params).toEqual(expect.arrayContaining(["note", asgId]));
  });

  it("404 for an unknown assignment", async () => {
    signInAs("admin");
    const res = await request(server).patch(byId).send({ adminNotes: "a" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Assignment not found.");
  });
});

describe("DELETE /api/v1/assignments/:id", () => {
  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).delete(`${BASE}/x`);
    expect(res.status).toBe(400);
  });

  it("soft-deletes a live assignment", async () => {
    signInAs("admin");
    fakeDb.queue([{ ...assignment, deletedAt: "2026-01-01T00:00:00.000Z" }]);

    const res = await request(server).delete(byId);

    expect(res.status).toBe(200);
    expect(res.body.deletedAt).toBeTruthy();
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "consultant_assignments" set/);
    expect(update!.sql).toMatch(/"deleted_at" is null/);
    expect(update!.params).toContain(asgId);
  });

  it("404 for an unknown or already deleted assignment", async () => {
    signInAs("admin");
    const res = await request(server).delete(byId);
    expect(res.status).toBe(404);
  });
});

describe("DELETE /api/v1/assignments/:id/permanent", () => {
  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).delete(`${BASE}/x/permanent`);
    expect(res.status).toBe(400);
  });

  it("hard-deletes the assignment", async () => {
    signInAs("admin");
    fakeDb.queue([assignment]);

    const res = await request(server).delete(`${byId}/permanent`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(assignment);
    const [del] = fakeDb.writes;
    expect(del!.sql).toMatch(/^delete from "consultant_assignments"/);
    expect(del!.params).toEqual([asgId]);
  });

  it("404 for an unknown assignment", async () => {
    signInAs("admin");
    const res = await request(server).delete(`${byId}/permanent`);
    expect(res.status).toBe(404);
  });
});

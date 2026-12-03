// Appointments API: role guards, consultant ownership scoping, overlap (409)
// checks and the 404 paths. The database is the SQL-recording fake
// (src/test/fake-db.ts); push notifications are replaced by spies.
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);

const push = vi.hoisted(() => ({
  notifyAppointmentCreated: vi.fn(),
  notifyAppointmentUpdated: vi.fn(),
  notifyAppointmentCancelled: vi.fn(),
}));
vi.mock("../notifications/push.notifications.js", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  ...push,
}));

import { fakeDb } from "../../test/fake-db.js";
import { ids, signInAs, signOut } from "../../test/auth-session.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

const base = "/api/v1/appointments";
const apptId = ids.entity;
const scheduledAt = "2026-08-01T14:30:00.000Z";

const appointment = {
  id: apptId,
  studentId: ids.student,
  consultantId: ids.consultant,
  title: "Kickoff",
  appointmentType: "online",
  scheduledAt,
  durationMinutes: 30,
};

const consultantBody = {
  studentId: ids.student,
  title: "Kickoff",
  scheduledAt,
  appointmentType: "online",
};
const adminBody = { ...consultantBody, consultantId: ids.consultant };

const uniqueViolation = () =>
  Object.assign(new Error("dup"), { code: "23505" });

const LOCK = /^select "id" from "users" where "users"\."id" = \$1 for update/;
const OVERLAP = /^select "id" from "appointments"/;

beforeEach(() => {
  fakeDb.reset();
  signOut();
  vi.clearAllMocks();
});

describe("role guards", () => {
  it.each([
    ["post", base],
    ["get", base],
    ["get", `${base}/${apptId}`],
    ["patch", `${base}/${apptId}`],
    ["delete", `${base}/${apptId}`],
    ["delete", `${base}/${apptId}/permanent`],
  ] as const)("%s %s: 401 without a session", async (method, path) => {
    const res = await request(server)[method](path).send({ title: "x" });
    expect(res.status).toBe(401);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each([
    ["post", base],
    ["get", base],
    ["get", `${base}/${apptId}`],
    ["patch", `${base}/${apptId}`],
    ["delete", `${base}/${apptId}`],
    ["delete", `${base}/${apptId}/permanent`],
  ] as const)("%s %s: 403 for a student", async (method, path) => {
    signInAs("student");
    const res = await request(server)[method](path).send(adminBody);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("403 for an unknown role", async () => {
    signInAs("superuser");
    const res = await request(server).get(base);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("permanent delete is admin-only (403 for a consultant, no writes)", async () => {
    signInAs("consultant");
    const res = await request(server).delete(`${base}/${apptId}/permanent`);
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });
});

describe("POST /api/v1/appointments", () => {
  it("admin creates an appointment after validating both parties", async () => {
    signInAs("admin");
    fakeDb.queue({ id: ids.consultant }, { id: ids.student });
    fakeDb.once(/^insert into "appointments"/, [appointment]);

    const res = await request(server).post(base).send(adminBody);

    expect(res.status).toBe(201);
    expect(res.body).toEqual(appointment);
    const [consultantLookup, studentLookup] = fakeDb.queries;
    expect(consultantLookup!.params).toEqual(
      expect.arrayContaining([ids.consultant, "consultant", "active"]),
    );
    expect(studentLookup!.params).toEqual(
      expect.arrayContaining([ids.student, "student", "active"]),
    );
    // Booking is serialised on the consultant row and checked for overlap.
    expect(fakeDb.find(LOCK)[0]!.params).toEqual([ids.consultant]);
    const overlap = fakeDb.find(OVERLAP)[0]!;
    expect(overlap.sql).toMatch(/make_interval/);
    expect(overlap.params).toEqual(
      expect.arrayContaining([
        ids.consultant,
        // new end = start + default 30 minutes
        "2026-08-01T15:00:00.000Z",
      ]),
    );
    const insert = fakeDb.writes[0]!;
    expect(insert.params).toEqual(
      expect.arrayContaining([ids.student, ids.consultant, "Kickoff", 30]),
    );
    expect(push.notifyAppointmentCreated).toHaveBeenCalledWith(appointment);
  });

  it("admin 404s for an unknown consultant and writes nothing", async () => {
    signInAs("admin");
    fakeDb.queue(undefined, { id: ids.student });

    const res = await request(server).post(base).send(adminBody);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Consultant not found.");
    expect(fakeDb.writes).toHaveLength(0);
    expect(push.notifyAppointmentCreated).not.toHaveBeenCalled();
  });

  it("admin 404s for an unknown student and writes nothing", async () => {
    signInAs("admin");
    fakeDb.queue({ id: ids.consultant }, undefined);

    const res = await request(server).post(base).send(adminBody);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Student not found.");
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("admin must name the consultant (400)", async () => {
    signInAs("admin");
    const res = await request(server).post(base).send(consultantBody);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("409 when the consultant already has an overlapping appointment", async () => {
    signInAs("admin");
    fakeDb.queue({ id: ids.consultant }, { id: ids.student });
    fakeDb.once(OVERLAP, [{ id: ids.entity2 }]);

    const res = await request(server).post(base).send(adminBody);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe(
      "Consultant already has an appointment in this time range.",
    );
    expect(fakeDb.writes).toHaveLength(0);
    expect(push.notifyAppointmentCreated).not.toHaveBeenCalled();
  });

  it("maps a unique-slot violation on insert to 409", async () => {
    signInAs("admin");
    fakeDb.queue({ id: ids.consultant }, { id: ids.student });
    fakeDb.once(/^insert into "appointments"/, uniqueViolation());

    const res = await request(server).post(base).send(adminBody);

    expect(res.status).toBe(409);
    expect(res.body.error).toBe(
      "Consultant already has an appointment in this time range.",
    );
  });

  it("consultant schedules under their own id with an assigned student", async () => {
    signInAs("consultant");
    fakeDb.queue({ id: ids.student }, { id: "assignment" });
    fakeDb.once(/^insert into "appointments"/, [appointment]);

    const res = await request(server)
      .post(base)
      .send({ ...consultantBody, durationMinutes: 60 });

    expect(res.status).toBe(201);
    expect(res.body).toEqual(appointment);
    const assignment = fakeDb.find(/"consultant_assignments"/)[0]!;
    expect(assignment.sql).toMatch(/"deleted_at" is null/);
    expect(assignment.params).toEqual(
      expect.arrayContaining([ids.consultant, ids.student]),
    );
    expect(fakeDb.find(LOCK)[0]!.params).toEqual([ids.consultant]);
    expect(fakeDb.find(OVERLAP)[0]!.params).toEqual(
      expect.arrayContaining([ids.consultant, "2026-08-01T15:30:00.000Z"]),
    );
    const insert = fakeDb.writes[0]!;
    expect(insert.params).toEqual(
      expect.arrayContaining([ids.student, ids.consultant, 60]),
    );
    expect(push.notifyAppointmentCreated).toHaveBeenCalledWith(appointment);
  });

  it("consultant cannot pick another consultant: consultantId is stripped", async () => {
    signInAs("consultant");
    fakeDb.queue({ id: ids.student }, { id: "assignment" });
    fakeDb.once(/^insert into "appointments"/, [appointment]);

    const res = await request(server)
      .post(base)
      .send({ ...consultantBody, consultantId: ids.otherConsultant });

    expect(res.status).toBe(201);
    const insert = fakeDb.writes[0]!;
    expect(insert.params).toContain(ids.consultant);
    expect(insert.params).not.toContain(ids.otherConsultant);
  });

  it("consultant gets 403 for a student not assigned to them (no writes)", async () => {
    signInAs("consultant");
    fakeDb.queue({ id: ids.student }, undefined);

    const res = await request(server).post(base).send(consultantBody);

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Student is not assigned to you.");
    expect(fakeDb.writes).toHaveLength(0);
    expect(fakeDb.find(LOCK)).toHaveLength(0);
  });

  it("consultant gets 404 for an inactive/unknown student", async () => {
    signInAs("consultant");
    const res = await request(server).post(base).send(consultantBody);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Student not found.");
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("consultant gets 409 on overlap", async () => {
    signInAs("consultant");
    fakeDb.queue({ id: ids.student }, { id: "assignment" });
    fakeDb.once(OVERLAP, [{ id: ids.entity2 }]);

    const res = await request(server).post(base).send(consultantBody);

    expect(res.status).toBe(409);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("propagates unexpected database errors as 500", async () => {
    signInAs("consultant");
    fakeDb.queue(new Error("boom"));

    const res = await request(server).post(base).send(consultantBody);

    expect(res.status).toBe(500);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it.each([
    ["missing title", { ...consultantBody, title: undefined }],
    ["blank title", { ...consultantBody, title: "   " }],
    ["bad studentId", { ...consultantBody, studentId: "nope" }],
    ["bad type", { ...consultantBody, appointmentType: "phone" }],
    ["bad date", { ...consultantBody, scheduledAt: "not-a-date" }],
    ["too short", { ...consultantBody, durationMinutes: 4 }],
    ["too long", { ...consultantBody, durationMinutes: 481 }],
    ["fractional duration", { ...consultantBody, durationMinutes: 30.5 }],
    ["bad meeting link", { ...consultantBody, meetingLink: "not a url" }],
  ])("400 on %s", async (_label, body) => {
    signInAs("consultant");
    const res = await request(server).post(base).send(body);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });
});

describe("GET /api/v1/appointments", () => {
  it("admin lists all live appointments with filters and pagination", async () => {
    signInAs("admin");
    fakeDb.queue([appointment], 11);

    const res = await request(server).get(
      `${base}?page=2&limit=5&studentId=${ids.student}&consultantId=${ids.consultant}&from=2026-01-01T00:00:00Z&to=2026-12-31T00:00:00Z`,
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [appointment],
      pagination: { page: 2, limit: 5, total: 11 },
    });
    const [list, count] = fakeDb.queries;
    expect(list!.sql).toMatch(/"deleted_at" is null/);
    expect(list!.params).toEqual(
      expect.arrayContaining([
        ids.student,
        ids.consultant,
        "2026-01-01T00:00:00.000Z",
        "2026-12-31T00:00:00.000Z",
        5,
      ]),
    );
    expect(count!.sql).toMatch(/count\(\*\)/);
    expect(count!.params).toEqual([
      ids.student,
      ids.consultant,
      "2026-01-01T00:00:00.000Z",
      "2026-12-31T00:00:00.000Z",
    ]);
  });

  it("admin without filters only excludes soft-deleted rows", async () => {
    signInAs("admin");
    fakeDb.queue([], 0);

    const res = await request(server).get(base);

    expect(res.status).toBe(200);
    expect(res.body.pagination).toEqual({ page: 1, limit: 20, total: 0 });
    expect(fakeDb.queries[1]!.params).toEqual([]);
  });

  it("consultant is always scoped to their own appointments", async () => {
    signInAs("consultant");
    fakeDb.queue([appointment], 1);

    const res = await request(server).get(
      `${base}?consultantId=${ids.otherConsultant}&studentId=${ids.student}&from=2026-01-01T00:00:00Z&to=2026-12-31T00:00:00Z`,
    );

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([appointment]);
    for (const q of fakeDb.queries) {
      expect(q.params).toContain(ids.consultant);
      expect(q.params).not.toContain(ids.otherConsultant);
    }
    expect(fakeDb.queries[1]!.params).toEqual([
      ids.consultant,
      ids.student,
      "2026-01-01T00:00:00.000Z",
      "2026-12-31T00:00:00.000Z",
    ]);
  });

  it("consultant without filters is still scoped", async () => {
    signInAs("consultant");
    fakeDb.queue([], 0);

    const res = await request(server).get(base);

    expect(res.status).toBe(200);
    expect(fakeDb.queries[1]!.params).toEqual([ids.consultant]);
  });

  it("propagates a database failure as 500", async () => {
    signInAs("admin");
    fakeDb.queue(new Error("boom"), 0);
    const res = await request(server).get(base);
    expect(res.status).toBe(500);
  });

  it.each([
    ["limit too high", "limit=101"],
    ["page zero", "page=0"],
    ["bad studentId", "studentId=x"],
    ["bad consultantId", "consultantId=x"],
    ["bad from", "from=garbage"],
  ])("400 on %s", async (_label, qs) => {
    signInAs("admin");
    const res = await request(server).get(`${base}?${qs}`);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });
});

describe("GET /api/v1/appointments/:id", () => {
  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).get(`${base}/nope`);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("admin reads any live appointment", async () => {
    signInAs("admin");
    fakeDb.queue(appointment);

    const res = await request(server).get(`${base}/${apptId}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(appointment);
    const [q] = fakeDb.queries;
    expect(q!.sql).toMatch(/"deleted_at" is null/);
    expect(q!.params).toContain(apptId);
    expect(q!.params).not.toContain(ids.admin);
  });

  it("admin gets 404 for an unknown appointment", async () => {
    signInAs("admin");
    const res = await request(server).get(`${base}/${apptId}`);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Appointment not found.");
  });

  it("consultant lookup is scoped to their own appointments", async () => {
    signInAs("consultant");
    fakeDb.queue(appointment);

    const res = await request(server).get(`${base}/${apptId}`);

    expect(res.status).toBe(200);
    expect(fakeDb.queries[0]!.params).toEqual(
      expect.arrayContaining([apptId, ids.consultant]),
    );
  });

  it("consultant gets 404 for someone else's appointment", async () => {
    signInAs("consultant");
    const res = await request(server).get(`${base}/${apptId}`);
    expect(res.status).toBe(404);
    expect(fakeDb.queries[0]!.params).toContain(ids.consultant);
  });
});

describe("PATCH /api/v1/appointments/:id", () => {
  const current = {
    consultantId: ids.consultant,
    scheduledAt: new Date(scheduledAt),
    durationMinutes: 30,
  };

  it("admin edit without timing changes skips the overlap check", async () => {
    signInAs("admin");
    fakeDb.queue(current, [{ ...appointment, title: "Renamed" }]);

    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ title: "Renamed" });

    expect(res.status).toBe(200);
    expect(res.body.title).toBe("Renamed");
    expect(fakeDb.find(LOCK)).toHaveLength(0);
    expect(fakeDb.find(OVERLAP)).toHaveLength(0);
    const update = fakeDb.writes[0]!;
    expect(update.sql).toMatch(/^update "appointments"/);
    expect(update.sql).toMatch(/"deleted_at" is null/);
    expect(update.params).toEqual(expect.arrayContaining(["Renamed", apptId]));
    expect(push.notifyAppointmentUpdated).toHaveBeenCalledWith({
      ...appointment,
      title: "Renamed",
    });
  });

  it("admin reassigning the consultant checks the new consultant's calendar", async () => {
    signInAs("admin");
    fakeDb.queue({ id: ids.otherConsultant }, current);
    fakeDb.once(/^update "appointments"/, [
      { ...appointment, consultantId: ids.otherConsultant },
    ]);

    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ consultantId: ids.otherConsultant });

    expect(res.status).toBe(200);
    expect(fakeDb.queries[0]!.params).toEqual(
      expect.arrayContaining([ids.otherConsultant, "consultant", "active"]),
    );
    expect(fakeDb.find(LOCK)[0]!.params).toEqual([ids.otherConsultant]);
    const overlap = fakeDb.find(OVERLAP)[0]!;
    // Merged with the current timing; the appointment itself is excluded.
    expect(overlap.params).toEqual(
      expect.arrayContaining([
        ids.otherConsultant,
        "2026-08-01T15:00:00.000Z",
        apptId,
      ]),
    );
  });

  it("admin reassigning to an unknown consultant is 404 (no writes)", async () => {
    signInAs("admin");
    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ consultantId: ids.otherConsultant });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Consultant not found.");
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("admin gets 404 when the appointment does not exist", async () => {
    signInAs("admin");
    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ durationMinutes: 45 });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Appointment not found.");
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("admin gets 404 when the row vanishes before the update", async () => {
    signInAs("admin");
    fakeDb.queue(current);
    fakeDb.once(/^update "appointments"/, []);

    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ title: "x" });

    expect(res.status).toBe(404);
    expect(push.notifyAppointmentUpdated).not.toHaveBeenCalled();
  });

  it("admin moving the time onto a busy slot is 409", async () => {
    signInAs("admin");
    fakeDb.queue(current);
    fakeDb.once(OVERLAP, [{ id: ids.entity2 }]);

    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ scheduledAt: "2026-08-02T10:00:00Z", durationMinutes: 90 });

    expect(res.status).toBe(409);
    expect(fakeDb.find(OVERLAP)[0]!.params).toEqual(
      expect.arrayContaining([ids.consultant, "2026-08-02T11:30:00.000Z"]),
    );
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("maps a unique-slot violation on update to 409", async () => {
    signInAs("admin");
    fakeDb.queue(current);
    fakeDb.once(/^update "appointments"/, uniqueViolation());

    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ scheduledAt: "2026-08-02T10:00:00Z" });

    expect(res.status).toBe(409);
  });

  it("admin cannot change the student (studentId is stripped)", async () => {
    signInAs("admin");
    fakeDb.queue(current, [appointment]);

    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ title: "t", studentId: ids.otherStudent });

    expect(res.status).toBe(200);
    expect(fakeDb.writes[0]!.params).not.toContain(ids.otherStudent);
  });

  it("consultant edits their own appointment, scoped by consultant id", async () => {
    signInAs("consultant");
    fakeDb.queue({ scheduledAt: current.scheduledAt, durationMinutes: 30 }, [
      { ...appointment, durationMinutes: 60 },
    ]);
    // the queue is consumed in order: current, lock, overlap, update
    fakeDb.once(LOCK, []).once(OVERLAP, []);

    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ durationMinutes: 60 });

    expect(res.status).toBe(200);
    expect(res.body.durationMinutes).toBe(60);
    expect(fakeDb.queries[0]!.params).toEqual(
      expect.arrayContaining([apptId, ids.consultant]),
    );
    expect(fakeDb.find(LOCK)[0]!.params).toEqual([ids.consultant]);
    expect(fakeDb.find(OVERLAP)[0]!.params).toEqual(
      expect.arrayContaining([
        ids.consultant,
        "2026-08-01T15:30:00.000Z",
        apptId,
      ]),
    );
    const update = fakeDb.writes[0]!;
    expect(update.params).toEqual(
      expect.arrayContaining([60, apptId, ids.consultant]),
    );
    expect(push.notifyAppointmentUpdated).toHaveBeenCalled();
  });

  it("consultant edit without timing changes skips the overlap check", async () => {
    signInAs("consultant");
    fakeDb.queue(current, [appointment]);

    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ description: "agenda" });

    expect(res.status).toBe(200);
    expect(fakeDb.find(OVERLAP)).toHaveLength(0);
  });

  it("consultant cannot reassign the appointment (consultantId stripped)", async () => {
    signInAs("consultant");
    fakeDb.queue(current, [appointment]);

    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ title: "t", consultantId: ids.otherConsultant });

    expect(res.status).toBe(200);
    expect(fakeDb.writes[0]!.params).not.toContain(ids.otherConsultant);
    // no consultant lookup was performed for a consultant edit
    expect(fakeDb.find(/"role" = \$/)).toHaveLength(0);
  });

  it("consultant gets 404 for someone else's appointment (no writes)", async () => {
    signInAs("consultant");
    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ scheduledAt: "2026-08-02T10:00:00Z" });
    expect(res.status).toBe(404);
    expect(fakeDb.queries[0]!.params).toContain(ids.consultant);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("consultant gets 404 when the scoped update matches nothing", async () => {
    signInAs("consultant");
    fakeDb.queue(current);
    fakeDb.once(/^update "appointments"/, []);

    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ title: "x" });

    expect(res.status).toBe(404);
  });

  it("consultant gets 409 on overlap", async () => {
    signInAs("consultant");
    fakeDb.queue(current);
    fakeDb.once(OVERLAP, [{ id: ids.entity2 }]);

    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ scheduledAt: "2026-08-02T10:00:00Z" });

    expect(res.status).toBe(409);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it.each([
    ["empty body", {}],
    ["bad duration", { durationMinutes: 1 }],
    ["title too long", { title: "x".repeat(201) }],
    ["description too long", { description: "x".repeat(1001) }],
  ])("400 on %s", async (_label, body) => {
    signInAs("consultant");
    const res = await request(server).patch(`${base}/${apptId}`).send(body);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 on an invalid consultantId for an admin", async () => {
    signInAs("admin");
    const res = await request(server)
      .patch(`${base}/${apptId}`)
      .send({ consultantId: "x" });
    expect(res.status).toBe(400);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).patch(`${base}/x`).send({ title: "t" });
    expect(res.status).toBe(400);
  });
});

describe("DELETE /api/v1/appointments/:id", () => {
  it("admin soft-deletes any live appointment and notifies", async () => {
    signInAs("admin");
    fakeDb.queue([appointment]);

    const res = await request(server).delete(`${base}/${apptId}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(appointment);
    const update = fakeDb.writes[0]!;
    expect(update.sql).toMatch(
      /^update "appointments" set .*"deleted_at" = \$2 where/,
    );
    expect(update.params).toContain(apptId);
    expect(update.params).not.toContain(ids.admin);
    expect(push.notifyAppointmentCancelled).toHaveBeenCalledWith(appointment);
  });

  it("admin gets 404 for an unknown appointment", async () => {
    signInAs("admin");
    const res = await request(server).delete(`${base}/${apptId}`);
    expect(res.status).toBe(404);
    expect(push.notifyAppointmentCancelled).not.toHaveBeenCalled();
  });

  it("consultant soft-delete is scoped to their own appointments", async () => {
    signInAs("consultant");
    fakeDb.queue([appointment]);

    const res = await request(server).delete(`${base}/${apptId}`);

    expect(res.status).toBe(200);
    expect(fakeDb.writes[0]!.params).toEqual(
      expect.arrayContaining([apptId, ids.consultant]),
    );
    expect(push.notifyAppointmentCancelled).toHaveBeenCalled();
  });

  it("consultant gets 404 for someone else's appointment", async () => {
    signInAs("consultant");
    const res = await request(server).delete(`${base}/${apptId}`);
    expect(res.status).toBe(404);
    expect(fakeDb.writes[0]!.params).toContain(ids.consultant);
    expect(push.notifyAppointmentCancelled).not.toHaveBeenCalled();
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).delete(`${base}/x`);
    expect(res.status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);
  });
});

describe("DELETE /api/v1/appointments/:id/permanent", () => {
  it("admin hard-deletes an appointment", async () => {
    signInAs("admin");
    fakeDb.queue([appointment]);

    const res = await request(server).delete(`${base}/${apptId}/permanent`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(appointment);
    const del = fakeDb.writes[0]!;
    expect(del.sql).toMatch(/^delete from "appointments"/);
    expect(del.params).toEqual([apptId]);
  });

  it("404 for an unknown appointment", async () => {
    signInAs("admin");
    const res = await request(server).delete(`${base}/${apptId}/permanent`);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Appointment not found.");
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).delete(`${base}/x/permanent`);
    expect(res.status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);
  });
});

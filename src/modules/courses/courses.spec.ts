// Courses API: role guards, consultant ownership scoping, enrollments and the
// 404/409 paths. The database is the SQL-recording fake (src/test/fake-db.ts);
// push notifications are replaced by spies.
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);

const push = vi.hoisted(() => ({
  notifyCourseAssignedToConsultant: vi.fn(),
  notifyCourseCancelled: vi.fn(),
  notifyCourseEnrolled: vi.fn(),
  notifyCourseUnenrolled: vi.fn(),
  notifyCourseUpdated: vi.fn(),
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

const base = "/api/v1/courses";
const courseId = ids.entity;

const course = {
  id: courseId,
  consultantId: ids.consultant,
  courseName: "German A1",
  meetingLink: null,
  consultantNotes: null,
};

const enrollment = {
  id: ids.entity2,
  courseId,
  studentId: ids.student,
};

const uniqueViolation = () =>
  Object.assign(new Error("dup"), { code: "23505" });

beforeEach(() => {
  fakeDb.reset();
  signOut();
  vi.clearAllMocks();
});

const enrollPath = `${base}/${courseId}/enrollments`;
const unenrollPath = `${enrollPath}/${ids.student}`;

describe("role guards", () => {
  const all = [
    ["post", base],
    ["get", base],
    ["get", `${base}/${courseId}`],
    ["patch", `${base}/${courseId}`],
    ["delete", `${base}/${courseId}`],
    ["delete", `${base}/${courseId}/permanent`],
    ["post", enrollPath],
    ["delete", unenrollPath],
  ] as const;

  it.each(all)("%s %s: 401 without a session", async (method, path) => {
    const res = await request(server)[method](path).send({});
    expect(res.status).toBe(401);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each(all)("%s %s: 403 for a student", async (method, path) => {
    signInAs("student");
    const body = { courseName: "x", studentId: ids.student };
    const res = await request(server)[method](path).send(body);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each([
    ["post", base],
    ["delete", `${base}/${courseId}`],
    ["delete", `${base}/${courseId}/permanent`],
    ["post", enrollPath],
    ["delete", unenrollPath],
  ] as const)(
    "%s %s: admin-only, 403 for a consultant",
    async (method, path) => {
      signInAs("consultant");
      const body = { courseName: "x", studentId: ids.student };
      const res = await request(server)[method](path).send(body);
      expect(res.status).toBe(403);
      expect(fakeDb.queries).toHaveLength(0);
      expect(fakeDb.writes).toHaveLength(0);
    },
  );
});

describe("POST /api/v1/courses", () => {
  it("creates a course with an active consultant and notifies them", async () => {
    signInAs("admin");
    fakeDb.queue({ id: ids.consultant }, [course]);

    const res = await request(server)
      .post(base)
      .send({ courseName: "  German A1 ", consultantId: ids.consultant });

    expect(res.status).toBe(201);
    expect(res.body).toEqual(course);
    expect(fakeDb.queries[0]!.params).toEqual(
      expect.arrayContaining([ids.consultant, "consultant", "active"]),
    );
    const insert = fakeDb.writes[0]!;
    expect(insert.sql).toMatch(/^insert into "courses"/);
    // trimmed by the validator
    expect(insert.params).toEqual(
      expect.arrayContaining([ids.consultant, "German A1"]),
    );
    expect(push.notifyCourseAssignedToConsultant).toHaveBeenCalledWith(course);
  });

  it("creates an unassigned course without a consultant lookup or notification", async () => {
    signInAs("admin");
    fakeDb.queue([{ ...course, consultantId: null }]);

    const res = await request(server)
      .post(base)
      .send({ courseName: "German A1" });

    expect(res.status).toBe(201);
    expect(fakeDb.queries).toHaveLength(1);
    expect(fakeDb.writes).toHaveLength(1);
    expect(push.notifyCourseAssignedToConsultant).not.toHaveBeenCalled();
  });

  it("404 for an unknown consultant and nothing is inserted", async () => {
    signInAs("admin");
    const res = await request(server)
      .post(base)
      .send({ courseName: "German A1", consultantId: ids.consultant });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Consultant not found.");
    expect(fakeDb.writes).toHaveLength(0);
  });

  it.each([
    ["missing name", {}],
    ["blank name", { courseName: "  " }],
    ["name too long", { courseName: "x".repeat(201) }],
    ["bad consultantId", { courseName: "c", consultantId: "x" }],
    ["bad startDate", { courseName: "c", startDate: "2026-13-01" }],
    ["datetime endDate", { courseName: "c", endDate: "2026-01-01T00:00:00Z" }],
  ])("400 on %s", async (_label, body) => {
    signInAs("admin");
    const res = await request(server).post(base).send(body);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("propagates a database failure as 500", async () => {
    signInAs("admin");
    fakeDb.queue(new Error("boom"));
    const res = await request(server).post(base).send({ courseName: "c" });
    expect(res.status).toBe(500);
  });
});

describe("GET /api/v1/courses", () => {
  it("admin lists all live courses with pagination", async () => {
    signInAs("admin");
    fakeDb.queue([course], 9);

    const res = await request(server).get(`${base}?page=2&limit=4`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [course],
      pagination: { page: 2, limit: 4, total: 9 },
    });
    const [list, count] = fakeDb.queries;
    expect(list!.sql).toMatch(/"deleted_at" is null/);
    expect(list!.params).toEqual(expect.arrayContaining([4, 4]));
    expect(count!.params).toEqual([]);
  });

  it("admin may filter by consultant", async () => {
    signInAs("admin");
    fakeDb.queue([course], 1);

    const res = await request(server).get(
      `${base}?consultantId=${ids.otherConsultant}`,
    );

    expect(res.status).toBe(200);
    expect(fakeDb.queries[1]!.params).toEqual([ids.otherConsultant]);
  });

  it("consultant is always scoped to their own courses", async () => {
    signInAs("consultant");
    fakeDb.queue([course], 1);

    const res = await request(server).get(
      `${base}?consultantId=${ids.otherConsultant}`,
    );

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([course]);
    const [list, count] = fakeDb.queries;
    // enrolled students are embedded for the consultant
    expect(list!.sql).toMatch(/"student_courses"/);
    expect(list!.params).toContain(ids.consultant);
    expect(list!.params).not.toContain(ids.otherConsultant);
    expect(count!.params).toEqual([ids.consultant]);
  });

  it.each([["limit=0"], ["page=-1"], ["consultantId=x"]])(
    "400 on %s",
    async (qs) => {
      signInAs("admin");
      const res = await request(server).get(`${base}?${qs}`);
      expect(res.status).toBe(400);
      expect(fakeDb.queries).toHaveLength(0);
    },
  );

  it("propagates a database failure as 500", async () => {
    signInAs("consultant");
    fakeDb.queue(new Error("boom"), 0);
    const res = await request(server).get(base);
    expect(res.status).toBe(500);
  });
});

describe("GET /api/v1/courses/:id", () => {
  const withStudents = {
    ...course,
    consultant: { id: ids.consultant },
    students: [{ student: { id: ids.student } }],
  };

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).get(`${base}/nope`);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("admin reads any live course with its enrolled-student count", async () => {
    signInAs("admin");
    fakeDb.queue(withStudents);

    const res = await request(server).get(`${base}/${courseId}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ...withStudents, enrolledStudentCount: 1 });
    const [q] = fakeDb.queries;
    expect(q!.sql).toMatch(/"deleted_at" is null/);
    expect(q!.params).toContain(courseId);
    expect(q!.params).not.toContain(ids.admin);
  });

  it("admin gets 404 for an unknown course", async () => {
    signInAs("admin");
    const res = await request(server).get(`${base}/${courseId}`);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Course not found.");
  });

  it("consultant read is scoped to their own course", async () => {
    signInAs("consultant");
    fakeDb.queue({ ...withStudents, students: [] });

    const res = await request(server).get(`${base}/${courseId}`);

    expect(res.status).toBe(200);
    expect(res.body.enrolledStudentCount).toBe(0);
    expect(fakeDb.queries[0]!.params).toEqual(
      expect.arrayContaining([courseId, ids.consultant]),
    );
  });

  it("consultant gets 404 for a course they do not own", async () => {
    signInAs("consultant");
    const res = await request(server).get(`${base}/${courseId}`);
    expect(res.status).toBe(404);
    expect(fakeDb.queries[0]!.params).toContain(ids.consultant);
  });
});

describe("PATCH /api/v1/courses/:id", () => {
  const path = `${base}/${courseId}`;

  it("admin edits student-visible fields and students are notified", async () => {
    signInAs("admin");
    const updated = { ...course, courseName: "German A2" };
    fakeDb.queue([updated]);

    const res = await request(server)
      .patch(path)
      .send({ courseName: "German A2" });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(updated);
    const update = fakeDb.writes[0]!;
    expect(update.sql).toMatch(/^update "courses"/);
    expect(update.sql).toMatch(/"deleted_at" is null/);
    expect(update.params).toEqual(
      expect.arrayContaining(["German A2", courseId]),
    );
    expect(push.notifyCourseUpdated).toHaveBeenCalledWith(updated);
    expect(push.notifyCourseAssignedToConsultant).not.toHaveBeenCalled();
  });

  it("admin editing only internal notes does not notify students", async () => {
    signInAs("admin");
    fakeDb.queue([course]);

    const res = await request(server)
      .patch(path)
      .send({ consultantNotes: "internal" });

    expect(res.status).toBe(200);
    expect(push.notifyCourseUpdated).not.toHaveBeenCalled();
  });

  it("admin reassigning the consultant validates and notifies the new one", async () => {
    signInAs("admin");
    const updated = { ...course, consultantId: ids.otherConsultant };
    fakeDb.queue({ id: ids.otherConsultant }, [updated]);

    const res = await request(server)
      .patch(path)
      .send({ consultantId: ids.otherConsultant });

    expect(res.status).toBe(200);
    expect(fakeDb.queries[0]!.params).toEqual(
      expect.arrayContaining([ids.otherConsultant, "consultant", "active"]),
    );
    expect(fakeDb.writes[0]!.params).toContain(ids.otherConsultant);
    expect(push.notifyCourseAssignedToConsultant).toHaveBeenCalledWith(updated);
    expect(push.notifyCourseUpdated).not.toHaveBeenCalled();
  });

  it("admin reassigning to an unknown consultant is 404 (no writes)", async () => {
    signInAs("admin");
    const res = await request(server)
      .patch(path)
      .send({ consultantId: ids.otherConsultant });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Consultant not found.");
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("admin gets 404 for an unknown course", async () => {
    signInAs("admin");
    const res = await request(server).patch(path).send({ level: "B1" });
    expect(res.status).toBe(404);
    expect(push.notifyCourseUpdated).not.toHaveBeenCalled();
  });

  it("admin cannot set the meeting link (stripped by the admin schema)", async () => {
    signInAs("admin");
    fakeDb.queue([course]);

    const res = await request(server)
      .patch(path)
      .send({ level: "B1", meetingLink: "https://evil.example/x" });

    expect(res.status).toBe(200);
    expect(fakeDb.writes[0]!.params).not.toContain("https://evil.example/x");
  });

  it("consultant edits the meeting link of their own course", async () => {
    signInAs("consultant");
    const updated = { ...course, meetingLink: "https://meet.example/a1" };
    fakeDb.queue([updated]);

    const res = await request(server)
      .patch(path)
      .send({ meetingLink: "https://meet.example/a1" });

    expect(res.status).toBe(200);
    const update = fakeDb.writes[0]!;
    expect(update.params).toEqual(
      expect.arrayContaining([
        "https://meet.example/a1",
        courseId,
        ids.consultant,
      ]),
    );
    // the link is student-visible, so enrolled students hear about it
    expect(push.notifyCourseUpdated).toHaveBeenCalledWith(updated);
  });

  it("consultant cannot change admin-only fields (stripped)", async () => {
    signInAs("consultant");
    fakeDb.queue([course]);

    const res = await request(server).patch(path).send({
      consultantNotes: "note",
      courseName: "Hijacked",
      consultantId: ids.otherConsultant,
    });

    expect(res.status).toBe(200);
    const update = fakeDb.writes[0]!;
    expect(update.params).not.toContain("Hijacked");
    expect(update.params).not.toContain(ids.otherConsultant);
    expect(update.params).toEqual(
      expect.arrayContaining(["note", courseId, ids.consultant]),
    );
    expect(push.notifyCourseUpdated).not.toHaveBeenCalled();
    expect(push.notifyCourseAssignedToConsultant).not.toHaveBeenCalled();
  });

  it("consultant only sending admin fields is a 400", async () => {
    signInAs("consultant");
    const res = await request(server)
      .patch(path)
      .send({ courseName: "Hijacked" });
    expect(res.status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("consultant gets 404 for a course they do not own", async () => {
    signInAs("consultant");
    const res = await request(server)
      .patch(path)
      .send({ consultantNotes: "note" });
    expect(res.status).toBe(404);
    expect(fakeDb.writes[0]!.params).toContain(ids.consultant);
    expect(push.notifyCourseUpdated).not.toHaveBeenCalled();
  });

  it.each([
    ["admin", {}],
    ["admin", { startDate: "01/02/2026" }],
    ["consultant", {}],
    ["consultant", { meetingLink: "not a url" }],
  ])("400 for %s body %j", async (role, body) => {
    signInAs(role);
    const res = await request(server).patch(path).send(body);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).patch(`${base}/x`).send({ level: "B1" });
    expect(res.status).toBe(400);
  });
});

describe("DELETE /api/v1/courses/:id", () => {
  it("soft-deletes a live course and notifies enrolled students", async () => {
    signInAs("admin");
    fakeDb.queue([course]);

    const res = await request(server).delete(`${base}/${courseId}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(course);
    const update = fakeDb.writes[0]!;
    expect(update.sql).toMatch(/^update "courses" set .*"deleted_at" = \$2/);
    expect(update.sql).toMatch(/"deleted_at" is null/);
    expect(update.params).toContain(courseId);
    expect(push.notifyCourseCancelled).toHaveBeenCalledWith(course);
  });

  it("404 for an unknown course and no notification", async () => {
    signInAs("admin");
    const res = await request(server).delete(`${base}/${courseId}`);
    expect(res.status).toBe(404);
    expect(push.notifyCourseCancelled).not.toHaveBeenCalled();
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).delete(`${base}/x`);
    expect(res.status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);
  });
});

describe("DELETE /api/v1/courses/:id/permanent", () => {
  it("hard-deletes a course", async () => {
    signInAs("admin");
    fakeDb.queue([course]);

    const res = await request(server).delete(`${base}/${courseId}/permanent`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(course);
    const del = fakeDb.writes[0]!;
    expect(del.sql).toMatch(/^delete from "courses"/);
    expect(del.params).toEqual([courseId]);
  });

  it("404 for an unknown course", async () => {
    signInAs("admin");
    const res = await request(server).delete(`${base}/${courseId}/permanent`);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Course not found.");
  });
});

describe("POST /api/v1/courses/:id/enrollments", () => {
  it("enrolls an active student into a live course", async () => {
    signInAs("admin");
    fakeDb.queue({ id: courseId }, { id: ids.student }, [enrollment]);

    const res = await request(server)
      .post(enrollPath)
      .send({ studentId: ids.student });

    expect(res.status).toBe(201);
    expect(res.body).toEqual(enrollment);
    const [courseLookup, studentLookup] = fakeDb.queries;
    expect(courseLookup!.sql).toMatch(/"deleted_at" is null/);
    expect(courseLookup!.params).toContain(courseId);
    expect(studentLookup!.params).toEqual(
      expect.arrayContaining([ids.student, "student", "active"]),
    );
    const insert = fakeDb.writes[0]!;
    expect(insert.sql).toMatch(/^insert into "student_courses"/);
    expect(insert.params).toEqual(
      expect.arrayContaining([courseId, ids.student]),
    );
    expect(push.notifyCourseEnrolled).toHaveBeenCalledWith(enrollment);
  });

  it("404 for an unknown course (student not even looked up)", async () => {
    signInAs("admin");
    const res = await request(server)
      .post(enrollPath)
      .send({ studentId: ids.student });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Course not found.");
    expect(fakeDb.queries).toHaveLength(1);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("404 for an unknown or inactive student", async () => {
    signInAs("admin");
    fakeDb.queue({ id: courseId });
    const res = await request(server)
      .post(enrollPath)
      .send({ studentId: ids.student });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Student not found.");
    expect(fakeDb.writes).toHaveLength(0);
    expect(push.notifyCourseEnrolled).not.toHaveBeenCalled();
  });

  it("409 when the student is already enrolled", async () => {
    signInAs("admin");
    fakeDb.queue({ id: courseId }, { id: ids.student }, uniqueViolation());

    const res = await request(server)
      .post(enrollPath)
      .send({ studentId: ids.student });

    expect(res.status).toBe(409);
    expect(res.body.error).toBe("Student is already enrolled in this course.");
    expect(push.notifyCourseEnrolled).not.toHaveBeenCalled();
  });

  it("propagates other database failures as 500", async () => {
    signInAs("admin");
    fakeDb.queue(new Error("boom"));
    const res = await request(server)
      .post(enrollPath)
      .send({ studentId: ids.student });
    expect(res.status).toBe(500);
  });

  it.each([
    ["bad body", enrollPath, { studentId: "x" }],
    ["missing studentId", enrollPath, {}],
    ["bad course id", `${base}/x/enrollments`, { studentId: ids.student }],
  ])("400 on %s", async (_label, path, body) => {
    signInAs("admin");
    const res = await request(server).post(path).send(body);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });
});

describe("DELETE /api/v1/courses/:id/enrollments/:studentId", () => {
  it("soft-deletes the active enrollment and notifies the student", async () => {
    signInAs("admin");
    fakeDb.queue([enrollment]);

    const res = await request(server).delete(unenrollPath);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(enrollment);
    const update = fakeDb.writes[0]!;
    expect(update.sql).toMatch(/^update "student_courses"/);
    expect(update.sql).toMatch(/"deleted_at" is null/);
    expect(update.params).toEqual(
      expect.arrayContaining([courseId, ids.student]),
    );
    expect(push.notifyCourseUnenrolled).toHaveBeenCalledWith(enrollment);
  });

  it("404 when there is no active enrollment", async () => {
    signInAs("admin");
    const res = await request(server).delete(unenrollPath);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Enrollment not found.");
    expect(push.notifyCourseUnenrolled).not.toHaveBeenCalled();
  });

  it("400 on a non-uuid student id", async () => {
    signInAs("admin");
    const res = await request(server).delete(`${enrollPath}/x`);
    expect(res.status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);
  });
});

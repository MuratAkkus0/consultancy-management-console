// Applications API: role guards, consultant/student ownership scoping, the
// role-specific body schemas and the push notifications fired on writes.
// The database is the SQL-recording fake (src/test/fake-db.ts).
import request from "supertest";
import type * as PushNotifications from "../notifications/push.notifications.js";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);
vi.mock("../notifications/push.notifications.js", async (importOriginal) => ({
  ...(await importOriginal<typeof PushNotifications>()),
  notifyApplicationCreated: vi.fn(),
  notifyApplicationUpdated: vi.fn(),
}));

import { fakeDb } from "../../test/fake-db.js";
import { ids, signInAs, signOut } from "../../test/auth-session.js";
import {
  notifyApplicationCreated,
  notifyApplicationUpdated,
} from "../notifications/push.notifications.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

const BASE = "/api/v1/applications";
const appId = ids.entity;
const byId = `${BASE}/${appId}`;

const application = {
  id: appId,
  studentId: ids.student,
  consultantId: ids.consultant,
  title: "MSc Informatics",
  status: "applied",
  consultantNotes: "private",
};

beforeEach(() => {
  fakeDb.reset();
  signOut();
  vi.clearAllMocks();
});

describe("POST /api/v1/applications", () => {
  const adminBody = {
    studentId: ids.student,
    consultantId: ids.consultant,
    title: "  MSc Informatics  ",
    monthlySalary: 1234.5,
  };

  it("401 without a session", async () => {
    const res = await request(server).post(BASE).send(adminBody);
    expect(res.status).toBe(401);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("403 for a student", async () => {
    signInAs("student");
    const res = await request(server).post(BASE).send(adminBody);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("403 for an unknown role", async () => {
    signInAs("superuser");
    const res = await request(server).post(BASE).send(adminBody);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 when an admin omits the consultantId", async () => {
    signInAs("admin");
    const res = await request(server)
      .post(BASE)
      .send({ studentId: ids.student, title: "x" });
    expect(res.status).toBe(400);
    expect(res.body.issues[0].path).toEqual(["consultantId"]);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each([
    ["empty title", { title: "   " }],
    ["negative salary", { monthlySalary: -1 }],
    ["salary above the cap", { monthlySalary: 10_000_000 }],
    ["bad url", { websiteLink: "not a url" }],
    ["bad date", { programStartDate: "2026-13-01" }],
    ["unknown status", { status: "pending" }],
  ])("400 on %s", async (_label, patch) => {
    signInAs("admin");
    const res = await request(server)
      .post(BASE)
      .send({ ...adminBody, ...patch });
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("admin creates for any active student/consultant pair", async () => {
    signInAs("admin");
    fakeDb
      .once(
        (q) =>
          q.sql.includes('from "users"') && q.params.includes("consultant"),
        { id: ids.consultant },
      )
      .once(
        (q) => q.sql.includes('from "users"') && q.params.includes("student"),
        {
          id: ids.student,
        },
      )
      .once(/^insert into "applications"/, [application]);

    const res = await request(server).post(BASE).send(adminBody);

    expect(res.status).toBe(201);
    expect(res.body).toEqual(application);
    const [insert] = fakeDb.writes;
    expect(insert!.params).toEqual(
      expect.arrayContaining([
        ids.student,
        ids.consultant,
        "MSc Informatics",
        "1234.50",
      ]),
    );
    // An admin is not constrained by assignments.
    expect(fakeDb.find(/consultant_assignments/)).toHaveLength(0);
    expect(notifyApplicationCreated).toHaveBeenCalledWith(application);
  });

  it("admin gets 404 when the consultant is not an active consultant", async () => {
    signInAs("admin");
    fakeDb.once(
      (q) => q.sql.includes('from "users"') && q.params.includes("student"),
      { id: ids.student },
    );

    const res = await request(server).post(BASE).send(adminBody);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Consultant not found.");
    const lookup = fakeDb.queries.find((q) => q.params.includes("consultant"));
    expect(lookup!.params).toEqual(
      expect.arrayContaining([ids.consultant, "consultant", "active"]),
    );
    expect(fakeDb.writes).toHaveLength(0);
    expect(notifyApplicationCreated).not.toHaveBeenCalled();
  });

  it("admin gets 404 when the student is not an active student", async () => {
    signInAs("admin");
    fakeDb.once(
      (q) => q.sql.includes('from "users"') && q.params.includes("consultant"),
      { id: ids.consultant },
    );

    const res = await request(server).post(BASE).send(adminBody);

    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Student not found.");
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("consultant files under their own id even if another consultantId is sent", async () => {
    signInAs("consultant");
    fakeDb.queue({ id: ids.student }, { id: "asg-1" }, [application]);

    const res = await request(server).post(BASE).send({
      studentId: ids.student,
      consultantId: ids.otherConsultant,
      title: "MSc",
      consultantNotes: "my note",
    });

    expect(res.status).toBe(201);
    const [studentLookup, assignment, insert] = fakeDb.queries;
    expect(studentLookup!.params).toEqual(
      expect.arrayContaining([ids.student, "student", "active"]),
    );
    expect(assignment!.sql).toMatch(/from "consultant_assignments"/);
    expect(assignment!.sql).toMatch(/"deleted_at" is null/);
    expect(assignment!.params).toEqual(
      expect.arrayContaining([ids.consultant, ids.student]),
    );
    expect(insert!.sql).toMatch(/^insert into "applications"/);
    expect(insert!.params).toEqual(
      expect.arrayContaining([ids.student, ids.consultant, "my note"]),
    );
    expect(insert!.params).not.toContain(ids.otherConsultant);
    expect(notifyApplicationCreated).toHaveBeenCalledWith(application);
  });

  it("consultant gets 403 for a student not assigned to them", async () => {
    signInAs("consultant");
    fakeDb.queue({ id: ids.student });

    const res = await request(server)
      .post(BASE)
      .send({ studentId: ids.student, title: "MSc" });

    expect(res.status).toBe(403);
    expect(res.body.error).toBe("Student is not assigned to you.");
    expect(fakeDb.writes).toHaveLength(0);
    expect(notifyApplicationCreated).not.toHaveBeenCalled();
  });

  it("consultant gets 404 for an inactive/unknown student", async () => {
    signInAs("consultant");

    const res = await request(server)
      .post(BASE)
      .send({ studentId: ids.student, title: "MSc" });

    expect(res.status).toBe(404);
    // Stops before the assignment check.
    expect(fakeDb.queries).toHaveLength(1);
    expect(fakeDb.writes).toHaveLength(0);
  });
});

describe("GET /api/v1/applications", () => {
  it("401 without a session", async () => {
    const res = await request(server).get(BASE);
    expect(res.status).toBe(401);
  });

  it("403 for a student", async () => {
    signInAs("student");
    const res = await request(server).get(BASE);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each([
    ["non-uuid studentId", "studentId=abc"],
    ["unknown status", "status=pending"],
    ["limit above 100", "limit=101"],
    ["page 0", "page=0"],
  ])("400 on %s", async (_label, qs) => {
    signInAs("admin");
    const res = await request(server).get(`${BASE}?${qs}`);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("admin lists all live applications with defaults", async () => {
    signInAs("admin");
    fakeDb.queue([application], 1);

    const res = await request(server).get(BASE);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [application],
      pagination: { page: 1, limit: 20, total: 1 },
    });
    const [list, count] = fakeDb.queries;
    expect(list!.sql).toMatch(/"deleted_at" is null/);
    expect(list!.params).not.toContain(ids.consultant);
    expect(count!.sql).toMatch(/count\(\*\)/);
  });

  it("admin filters by student, consultant and status", async () => {
    signInAs("admin");
    fakeDb.queue([], 0);

    const res = await request(server).get(
      `${BASE}?studentId=${ids.student}&consultantId=${ids.otherConsultant}&status=accepted&page=3&limit=10`,
    );

    expect(res.status).toBe(200);
    expect(res.body.pagination).toEqual({ page: 3, limit: 10, total: 0 });
    const [list, count] = fakeDb.queries;
    expect(list!.params).toEqual(
      expect.arrayContaining([
        ids.student,
        ids.otherConsultant,
        "accepted",
        10,
        20,
      ]),
    );
    expect(count!.params).toEqual([
      ids.student,
      ids.otherConsultant,
      "accepted",
    ]);
  });

  it("a database failure answers a generic 500 without leaking details", async () => {
    signInAs("admin");
    fakeDb.queue(new Error("relation does not exist"), 0);

    const res = await request(server).get(BASE);

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Internal server error");
    expect(JSON.stringify(res.body)).not.toContain("relation");
  });

  it("consultant is always scoped to their own id, ignoring consultantId", async () => {
    signInAs("consultant");
    fakeDb.queue([application], 1);

    const res = await request(server).get(
      `${BASE}?consultantId=${ids.otherConsultant}&studentId=${ids.student}&status=applied`,
    );

    expect(res.status).toBe(200);
    expect(res.body.data).toEqual([application]);
    const [list, count] = fakeDb.queries;
    for (const q of [list!, count!]) {
      expect(q.params).toEqual(
        expect.arrayContaining([ids.consultant, ids.student, "applied"]),
      );
      expect(q.params).not.toContain(ids.otherConsultant);
    }
  });
  it("consultant without filters is still scoped to their own id", async () => {
    signInAs("consultant");
    fakeDb.queue([], 0);

    const res = await request(server).get(BASE);

    expect(res.status).toBe(200);
    expect(fakeDb.queries[0]!.params).toContain(ids.consultant);
    expect(fakeDb.queries[1]!.params).toEqual([ids.consultant]);
  });
});

describe("GET /api/v1/applications/:id", () => {
  it("401 without a session", async () => {
    const res = await request(server).get(byId);
    expect(res.status).toBe(401);
  });

  it("403 for an unknown role", async () => {
    signInAs("guest");
    const res = await request(server).get(byId);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).get(`${BASE}/nope`);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("admin reads any application with both parties", async () => {
    signInAs("admin");
    fakeDb.queue(application);

    const res = await request(server).get(byId);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(application);
    const [q] = fakeDb.queries;
    expect(q!.params).toContain(appId);
    expect(q!.params).not.toContain(ids.consultant);
    expect(q!.sql).toMatch(/"student"/);
    expect(q!.sql).toMatch(/"consultant"/);
  });

  it("admin gets 404 for an unknown application", async () => {
    signInAs("admin");
    const res = await request(server).get(byId);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Application not found.");
  });

  it("consultant read is scoped to their own applications", async () => {
    signInAs("consultant");
    fakeDb.queue(application);

    const res = await request(server).get(byId);

    expect(res.status).toBe(200);
    const [q] = fakeDb.queries;
    expect(q!.params).toEqual(expect.arrayContaining([appId, ids.consultant]));
    expect(q!.sql).toMatch(/"deleted_at" is null/);
  });

  it("consultant gets 404 for someone else's application", async () => {
    signInAs("consultant");
    const res = await request(server).get(byId);
    expect(res.status).toBe(404);
  });

  it("student read is scoped to their own and never selects consultantNotes", async () => {
    signInAs("student");
    const { consultantNotes: _omit, ...studentView } = application;
    fakeDb.queue(studentView);

    const res = await request(server).get(byId);

    expect(res.status).toBe(200);
    expect(res.body).not.toHaveProperty("consultantNotes");
    const [q] = fakeDb.queries;
    expect(q!.params).toEqual(expect.arrayContaining([appId, ids.student]));
    expect(q!.sql).not.toMatch(/"consultant_notes"/);
  });

  it("student gets 404 for an application that is not theirs", async () => {
    signInAs("student");
    const res = await request(server).get(byId);
    expect(res.status).toBe(404);
  });
});

describe("PATCH /api/v1/applications/:id", () => {
  it("401 without a session", async () => {
    const res = await request(server).patch(byId).send({ title: "x" });
    expect(res.status).toBe(401);
  });

  it("403 for a student", async () => {
    signInAs("student");
    const res = await request(server).patch(byId).send({ title: "x" });
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).patch(`${BASE}/1`).send({ title: "x" });
    expect(res.status).toBe(400);
  });

  it("400 on an empty body", async () => {
    signInAs("admin");
    const res = await request(server).patch(byId).send({});
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("400 when an admin only sends consultantNotes (consultant-only field)", async () => {
    signInAs("admin");
    const res = await request(server)
      .patch(byId)
      .send({ consultantNotes: "x" });
    expect(res.status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("400 when a consultant only sends consultantId (cannot reassign)", async () => {
    signInAs("consultant");
    const res = await request(server)
      .patch(byId)
      .send({ consultantId: ids.otherConsultant });
    expect(res.status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("admin edits without reassigning: no consultant lookup", async () => {
    signInAs("admin");
    fakeDb.queue([{ ...application, title: "New" }]);

    const res = await request(server).patch(byId).send({ title: "New" });

    expect(res.status).toBe(200);
    expect(res.body.title).toBe("New");
    expect(fakeDb.queries).toHaveLength(1);
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "applications"/);
    expect(update!.params).toEqual(expect.arrayContaining(["New", appId]));
    expect(notifyApplicationUpdated).toHaveBeenCalledWith({
      ...application,
      title: "New",
    });
  });

  it("admin reassigns to an active consultant", async () => {
    signInAs("admin");
    fakeDb.queue({ id: ids.otherConsultant }, [
      { ...application, consultantId: ids.otherConsultant },
    ]);

    const res = await request(server)
      .patch(byId)
      .send({ consultantId: ids.otherConsultant });

    expect(res.status).toBe(200);
    const [lookup, update] = fakeDb.queries;
    expect(lookup!.params).toEqual(
      expect.arrayContaining([ids.otherConsultant, "consultant", "active"]),
    );
    expect(update!.params).toEqual(
      expect.arrayContaining([ids.otherConsultant, appId]),
    );
  });

  it("admin reassign 404s for an inactive consultant without writing", async () => {
    signInAs("admin");
    const res = await request(server)
      .patch(byId)
      .send({ consultantId: ids.otherConsultant });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Consultant not found.");
    expect(fakeDb.writes).toHaveLength(0);
    expect(notifyApplicationUpdated).not.toHaveBeenCalled();
  });

  it("admin gets 404 when the application does not exist", async () => {
    signInAs("admin");
    const res = await request(server).patch(byId).send({ status: "rejected" });
    expect(res.status).toBe(404);
    expect(notifyApplicationUpdated).not.toHaveBeenCalled();
  });

  it("consultant edit is scoped to their own application", async () => {
    signInAs("consultant");
    fakeDb.queue([{ ...application, status: "accepted" }]);

    const res = await request(server)
      .patch(byId)
      .send({ status: "accepted", consultantId: ids.otherConsultant });

    expect(res.status).toBe(200);
    const [update] = fakeDb.writes;
    expect(update!.params).toEqual(
      expect.arrayContaining(["accepted", appId, ids.consultant]),
    );
    expect(update!.params).not.toContain(ids.otherConsultant);
    expect(notifyApplicationUpdated).toHaveBeenCalledTimes(1);
  });

  it("consultant editing only consultantNotes does not notify the student", async () => {
    signInAs("consultant");
    fakeDb.queue([{ ...application, consultantNotes: "n" }]);

    const res = await request(server)
      .patch(byId)
      .send({ consultantNotes: "n" });

    expect(res.status).toBe(200);
    expect(fakeDb.writes[0]!.params).toEqual(
      expect.arrayContaining(["n", appId, ids.consultant]),
    );
    expect(notifyApplicationUpdated).not.toHaveBeenCalled();
  });

  it("consultant gets 404 for someone else's application", async () => {
    signInAs("consultant");
    const res = await request(server).patch(byId).send({ title: "x" });
    expect(res.status).toBe(404);
    expect(notifyApplicationUpdated).not.toHaveBeenCalled();
  });
});

describe("DELETE /api/v1/applications/:id", () => {
  it("401 without a session", async () => {
    const res = await request(server).delete(byId);
    expect(res.status).toBe(401);
  });

  it("403 for a student", async () => {
    signInAs("student");
    const res = await request(server).delete(byId);
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("consultant");
    const res = await request(server).delete(`${BASE}/x`);
    expect(res.status).toBe(400);
  });

  it("admin soft-deletes any live application", async () => {
    signInAs("admin");
    fakeDb.queue([{ ...application, deletedAt: "2026-01-01T00:00:00.000Z" }]);

    const res = await request(server).delete(byId);

    expect(res.status).toBe(200);
    expect(res.body.deletedAt).toBeTruthy();
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(
      /^update "applications" set .*"deleted_at" = \$2 where/,
    );
    expect(update!.sql).toMatch(/"deleted_at" is null/);
    expect(update!.params).toContain(appId);
    expect(update!.params).not.toContain(ids.consultant);
  });

  it("admin gets 404 for an unknown or already deleted application", async () => {
    signInAs("admin");
    const res = await request(server).delete(byId);
    expect(res.status).toBe(404);
  });

  it("consultant soft delete is scoped to their own application", async () => {
    signInAs("consultant");
    fakeDb.queue([application]);

    const res = await request(server).delete(byId);

    expect(res.status).toBe(200);
    expect(fakeDb.writes[0]!.params).toEqual(
      expect.arrayContaining([appId, ids.consultant]),
    );
  });

  it("consultant gets 404 for someone else's application", async () => {
    signInAs("consultant");
    const res = await request(server).delete(byId);
    expect(res.status).toBe(404);
  });
});

describe("DELETE /api/v1/applications/:id/permanent", () => {
  const path = `${byId}/permanent`;

  it("401 without a session", async () => {
    const res = await request(server).delete(path);
    expect(res.status).toBe(401);
  });

  it.each(["consultant", "student"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await request(server).delete(path);
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).delete(`${BASE}/x/permanent`);
    expect(res.status).toBe(400);
  });

  it("admin hard-deletes the row", async () => {
    signInAs("admin");
    fakeDb.queue([application]);

    const res = await request(server).delete(path);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(application);
    const [del] = fakeDb.writes;
    expect(del!.sql).toMatch(/^delete from "applications"/);
    expect(del!.params).toEqual([appId]);
  });

  it("admin gets 404 for an unknown application", async () => {
    signInAs("admin");
    const res = await request(server).delete(path);
    expect(res.status).toBe(404);
  });
});

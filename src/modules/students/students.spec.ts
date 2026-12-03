// Students API: role guards, consultant ownership scoping and the 404 paths.
// The database is the SQL-recording fake (src/test/fake-db.ts).
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);

import { fakeDb } from "../../test/fake-db.js";
import { ids, signInAs, signOut } from "../../test/auth-session.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

const student = {
  id: ids.student,
  role: "student",
  status: "active",
  name: "Stu Dent",
};

beforeEach(() => {
  fakeDb.reset();
  signOut();
});

describe("GET /api/v1/students", () => {
  it("401 without a session", async () => {
    const res = await request(server).get("/api/v1/students");
    expect(res.status).toBe(401);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each(["consultant", "student"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await request(server).get("/api/v1/students");
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("403 for an inactive account", async () => {
    signInAs("admin", { status: "inactive" });
    const res = await request(server).get("/api/v1/students");
    expect(res.status).toBe(403);
  });

  it("lists only live students with pagination for an admin", async () => {
    signInAs("admin");
    fakeDb.queue([student], 7);

    const res = await request(server).get("/api/v1/students?page=2&limit=5");

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [student],
      pagination: { page: 2, limit: 5, total: 7 },
    });
    const [list, count] = fakeDb.queries;
    expect(list!.params).toEqual(
      expect.arrayContaining(["deleted", "soft_deleted", "student", 5, 5]),
    );
    expect(count!.sql).toMatch(/count\(\*\)/);
    expect(count!.params).toEqual(["deleted", "soft_deleted", "student"]);
  });

  it("400 on an invalid limit", async () => {
    signInAs("admin");
    const res = await request(server).get("/api/v1/students?limit=500");
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });
});

describe("GET /api/v1/students/:id", () => {
  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    const res = await request(server).get("/api/v1/students/not-a-uuid");
    expect(res.status).toBe(400);
  });

  it("403 for a student", async () => {
    signInAs("student");
    const res = await request(server).get(`/api/v1/students/${ids.student}`);
    expect(res.status).toBe(403);
  });

  it("admin gets any live student", async () => {
    signInAs("admin");
    fakeDb.queue(student);

    const res = await request(server).get(`/api/v1/students/${ids.student}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(student);
    const [q] = fakeDb.queries;
    expect(q!.params).toEqual(expect.arrayContaining([ids.student, "student"]));
    // No consultant scoping for admins.
    expect(q!.sql).not.toMatch(/consultant_assignments/);
  });

  it("admin gets 404 for an unknown student", async () => {
    signInAs("admin");
    const res = await request(server).get(`/api/v1/students/${ids.student}`);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Student not found.");
  });

  it("consultant lookup is scoped to their active assignments", async () => {
    signInAs("consultant");
    fakeDb.queue(student);

    const res = await request(server).get(`/api/v1/students/${ids.student}`);

    expect(res.status).toBe(200);
    const [q] = fakeDb.queries;
    expect(q!.sql).toMatch(/"consultant_assignments"/);
    expect(q!.sql).toMatch(/"deleted_at" is null/);
    expect(q!.params).toEqual(
      expect.arrayContaining([ids.student, ids.consultant, "active"]),
    );
  });

  it("consultant gets 404 for a student not assigned to them", async () => {
    signInAs("consultant");
    const res = await request(server).get(`/api/v1/students/${ids.student}`);
    expect(res.status).toBe(404);
  });
});

describe("admin status changes", () => {
  const target = `/api/v1/students/${ids.student}`;

  it.each([
    ["post", `${target}/deactivate`],
    ["post", `${target}/activate`],
    ["delete", target],
    ["delete", `${target}/permanent`],
  ] as const)("%s %s is admin-only", async (method, path) => {
    signInAs("consultant");
    const res = await request(server)[method](path);
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("deactivates an active student", async () => {
    signInAs("admin");
    fakeDb.queue(student, [{ ...student, status: "inactive" }]);

    const res = await request(server).post(`${target}/deactivate`);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("inactive");
    const [lookup, update] = fakeDb.queries;
    expect(lookup!.params).toEqual(
      expect.arrayContaining([ids.student, "active"]),
    );
    expect(update!.sql).toMatch(/^update "users"/);
    expect(update!.params).toEqual(
      expect.arrayContaining(["inactive", ids.student]),
    );
  });

  it("deactivate 404s when the user is not a student", async () => {
    signInAs("admin");
    fakeDb.queue({ ...student, role: "consultant" });

    const res = await request(server).post(`${target}/deactivate`);

    expect(res.status).toBe(404);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("activates an inactive student", async () => {
    signInAs("admin");
    fakeDb.queue({ ...student, status: "inactive" }, [student]);

    const res = await request(server).post(`${target}/activate`);

    expect(res.status).toBe(200);
    expect(fakeDb.queries[0]!.params).toEqual(
      expect.arrayContaining([ids.student, "inactive"]),
    );
    expect(fakeDb.queries[1]!.params).toEqual(
      expect.arrayContaining(["active", ids.student]),
    );
  });

  it("activate 404s when no inactive student matches", async () => {
    signInAs("admin");
    const res = await request(server).post(`${target}/activate`);
    expect(res.status).toBe(404);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("soft delete closes the account, drops sessions and queues S3 keys", async () => {
    signInAs("admin");
    fakeDb
      .once(/^update "users"/, [{ ...student, status: "soft_deleted" }])
      .once(/^delete from "documents"/, [{ documentKey: "k1" }])
      .once(/^update "student_profiles"/, [{ userId: ids.student }]);

    const res = await request(server).delete(target);

    expect(res.status).toBe(200);
    expect(res.body.user.status).toBe("soft_deleted");
    const sqls = fakeDb.writes.map((q) =>
      q.sql.split(" ").slice(0, 3).join(" "),
    );
    expect(sqls).toEqual([
      'update "users" set',
      'delete from "sessions"',
      'delete from "push_subscriptions"',
      'delete from "documents"',
      'insert into "s3_deletion_queues"',
      'update "student_profiles" set',
    ]);
    const userUpdate = fakeDb.writes[0]!;
    expect(userUpdate.params).toEqual(
      expect.arrayContaining([
        ids.student,
        "student",
        "deleted",
        "soft_deleted",
      ]),
    );
    expect(fakeDb.writes[4]!.params).toEqual(["k1"]);
  });

  it("soft delete 404s (and writes nothing else) for an unknown student", async () => {
    signInAs("admin");
    const res = await request(server).delete(target);
    expect(res.status).toBe(404);
    expect(fakeDb.writes).toHaveLength(1);
  });

  it("permanent delete anonymises the user", async () => {
    signInAs("admin");
    fakeDb.once(/^update "users"/, [{ ...student, status: "deleted" }]);

    const res = await request(server).delete(`${target}/permanent`);

    expect(res.status).toBe(200);
    const update = fakeDb.writes[0]!;
    expect(update.params).toEqual(
      expect.arrayContaining([
        "Deleted User",
        `deleted+${ids.student}@deleted.invalid`,
        "deleted",
      ]),
    );
    expect(fakeDb.writes.map((q) => q.sql.split(" ")[2])).toEqual(
      expect.arrayContaining([
        '"accounts"',
        '"sessions"',
        '"student_profiles"',
      ]),
    );
    // No queue insert when the student had no documents.
    expect(fakeDb.find(/s3_deletion_queues/)).toHaveLength(0);
  });
});

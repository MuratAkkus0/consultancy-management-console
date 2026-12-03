// Consultants API: admin-only management, self-or-admin account closure,
// role checks on the target user and the 404 paths. The database is the
// SQL-recording fake (src/test/fake-db.ts).
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

const { signUpEmail } = vi.hoisted(() => ({ signUpEmail: vi.fn() }));

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
// The shared auth mock plus better-auth's signUpEmail, which create() calls.
vi.mock("../../lib/auth.js", async () => {
  const mod = (await import("../../test/auth-session.js")).authModuleMock();
  return { auth: { ...mod.auth, api: { ...mod.auth.api, signUpEmail } } };
});

import { fakeDb } from "../../test/fake-db.js";
import { ids, signInAs, signOut } from "../../test/auth-session.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

const base = "/api/v1/consultants";
const target = `${base}/${ids.consultant}`;

const consultant = {
  id: ids.consultant,
  role: "consultant",
  status: "active",
  firstName: "Con",
  lastName: "Sultant",
  name: "Con Sultant",
};
const profile = { userId: ids.consultant, maxActiveStudents: 5 };

beforeEach(() => {
  fakeDb.reset();
  signOut();
  vi.clearAllMocks();
});

describe("admin-only routes reject other callers", () => {
  it.each([
    ["get", base],
    ["post", base],
    ["get", target],
    ["patch", target],
    ["delete", `${target}/permanent`],
    ["post", `${target}/deactivate`],
    ["post", `${target}/activate`],
  ] as const)("%s %s", async (method, path) => {
    expect((await request(server)[method](path)).status).toBe(401);

    for (const role of ["consultant", "student"]) {
      signInAs(role);
      const res = await request(server)[method](path).send({});
      expect(res.status).toBe(403);
    }
    expect(fakeDb.queries).toHaveLength(0);
    expect(signUpEmail).not.toHaveBeenCalled();
  });
});

describe("GET /api/v1/consultants", () => {
  it("400 on an invalid limit", async () => {
    signInAs("admin");
    const res = await request(server).get(`${base}?limit=0`);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("lists live consultants with their profiles", async () => {
    signInAs("admin");
    const row = { ...consultant, consultantProfile: profile };
    fakeDb.queue([row], 1);

    const res = await request(server).get(`${base}?page=2&limit=3`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [row],
      pagination: { page: 2, limit: 3, total: 1 },
    });
    const [list] = fakeDb.queries;
    expect(list!.sql).toMatch(/"consultantProfile"/);
    expect(list!.params).toEqual(
      expect.arrayContaining(["consultant", "deleted", "soft_deleted", 3, 3]),
    );
  });

  // Regression (fixed in this PR): the total was an unfiltered
  // `db.$count(consultantProfilesTable)`, so it also counted soft-deleted /
  // anonymised consultants that `data` excludes.
  it("total counts only the live consultants that the list returns", async () => {
    signInAs("admin");
    fakeDb.queue([], 0);

    await request(server).get(base);

    const count = fakeDb.find(/count\(\*\)/)[0]!;
    expect(count.params).toEqual(
      expect.arrayContaining(["consultant", "deleted", "soft_deleted"]),
    );
  });
});

describe("POST /api/v1/consultants", () => {
  const body = {
    firstName: "Con",
    lastName: "Sultant",
    email: "con@example.test",
    password: "correct-horse-battery",
    phone: "+90 555",
    maxActiveStudents: 7,
  };

  it.each([
    { ...body, email: "not-an-email" },
    { ...body, password: "short" },
    { ...body, firstName: "" },
    { ...body, maxActiveStudents: 0 },
  ])("400 on invalid input %#", async (bad) => {
    signInAs("admin");
    const res = await request(server).post(base).send(bad);
    expect(res.status).toBe(400);
    expect(signUpEmail).not.toHaveBeenCalled();
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("signs the user up, promotes them to consultant and adds a profile", async () => {
    signInAs("admin");
    signUpEmail.mockResolvedValueOnce({ user: { id: ids.consultant } });
    fakeDb.once(/^update "users"/, [consultant]);

    const res = await request(server).post(base).send(body);

    expect(res.status).toBe(201);
    expect(res.body).toEqual(consultant);
    expect(signUpEmail).toHaveBeenCalledWith({
      body: {
        email: body.email,
        password: body.password,
        name: "Con Sultant",
        firstName: "Con",
        lastName: "Sultant",
        phone: body.phone,
      },
    });
    const [promote, insert] = fakeDb.writes;
    expect(promote!.sql).toMatch(/^update "users" set .*"role"/);
    expect(promote!.params).toEqual(
      expect.arrayContaining(["consultant", ids.consultant]),
    );
    expect(insert!.sql).toMatch(/^insert into "consultant_profiles"/);
    expect(insert!.params).toEqual(expect.arrayContaining([ids.consultant, 7]));
  });

  it("409 on a duplicate", async () => {
    signInAs("admin");
    signUpEmail.mockRejectedValueOnce(
      Object.assign(new Error("dup"), { code: "23505" }),
    );

    const res = await request(server).post(base).send(body);

    expect(res.status).toBe(409);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("500 on an unexpected failure", async () => {
    signInAs("admin");
    signUpEmail.mockResolvedValueOnce({ user: { id: ids.consultant } });
    fakeDb.once(/^update "users"/, new Error("boom"));

    const res = await request(server).post(base).send(body);

    expect(res.status).toBe(500);
    expect(fakeDb.find(/consultant_profiles/)).toHaveLength(0);
  });
});

describe("GET /api/v1/consultants/:id", () => {
  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    expect((await request(server).get(`${base}/nope`)).status).toBe(400);
  });

  it("returns a live consultant", async () => {
    signInAs("admin");
    const row = { ...consultant, consultantProfile: profile };
    fakeDb.queue(row);

    const res = await request(server).get(target);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(row);
    expect(fakeDb.queries[0]!.params).toEqual(
      expect.arrayContaining([ids.consultant, "deleted", "soft_deleted"]),
    );
  });

  it("404 for an unknown id", async () => {
    signInAs("admin");
    const res = await request(server).get(target);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("User not found.");
  });

  it("404 when the id belongs to a non-consultant", async () => {
    signInAs("admin");
    fakeDb.queue({ ...consultant, role: "student" });
    expect((await request(server).get(target)).status).toBe(404);
  });
});

describe("PATCH /api/v1/consultants/:id", () => {
  it.each([{}, { user: {} }, { user: { email: "bad" } }])(
    "400 on invalid input %j",
    async (body) => {
      signInAs("admin");
      const res = await request(server).patch(target).send(body);
      expect(res.status).toBe(400);
      expect(fakeDb.queries).toHaveLength(0);
    },
  );

  it("404 (no writes) when the user is not an active consultant", async () => {
    signInAs("admin");
    fakeDb.queue({ ...consultant, role: "admin" });

    const res = await request(server)
      .patch(target)
      .send({ user: { firstName: "New" } });

    expect(res.status).toBe(404);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("404 for an unknown or inactive consultant", async () => {
    signInAs("admin");
    const res = await request(server)
      .patch(target)
      .send({ user: { firstName: "New" } });
    expect(res.status).toBe(404);
    expect(fakeDb.queries[0]!.params).toEqual(
      expect.arrayContaining([ids.consultant, "active"]),
    );
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("updates user fields and rebuilds the display name", async () => {
    signInAs("admin");
    const updated = { ...consultant, firstName: "New", name: "New Sultant" };
    fakeDb
      .once(/^select/, { ...consultant, consultantProfile: profile })
      .once(/^select/, updated);

    const res = await request(server)
      .patch(target)
      .send({ user: { firstName: "New" } });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(updated);
    expect(fakeDb.writes).toHaveLength(1);
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "users"/);
    expect(update!.params).toEqual(
      expect.arrayContaining(["New", "New Sultant", ids.consultant, "active"]),
    );
  });

  it("updates only the profile when only profile fields are sent", async () => {
    signInAs("admin");
    fakeDb
      .once(/^select/, { ...consultant, consultantProfile: profile })
      .once(/^select/, consultant);

    const res = await request(server)
      .patch(target)
      .send({ consultantProfile: { bio: "Hello", isAvailable: false } });

    expect(res.status).toBe(200);
    expect(fakeDb.writes).toHaveLength(1);
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "consultant_profiles"/);
    expect(update!.sql).toMatch(/"deleted_at" is null/);
    expect(update!.params).toEqual(
      expect.arrayContaining(["Hello", false, ids.consultant]),
    );
  });

  it("updates both user and profile in one request", async () => {
    signInAs("admin");
    fakeDb
      .once(/^select/, { ...consultant, consultantProfile: profile })
      .once(/^select/, consultant);

    const res = await request(server)
      .patch(target)
      .send({
        user: { lastName: "Other" },
        consultantProfile: { yearsOfExperience: 4 },
      });

    expect(res.status).toBe(200);
    expect(fakeDb.writes.map((q) => q.sql.split(" ")[1])).toEqual([
      '"users"',
      '"consultant_profiles"',
    ]);
    expect(fakeDb.writes[0]!.params).toContain("Con Other");
  });

  // Regression (fixed in this PR): editConsultantSchema used
  // `birthDate: z.date()`, which a JSON string never satisfies, so birthDate
  // could not be edited at all (always 400).
  it("accepts an ISO birthDate in the JSON body", async () => {
    signInAs("admin");
    fakeDb
      .once(/^select/, { ...consultant, consultantProfile: profile })
      .once(/^select/, consultant);

    const res = await request(server)
      .patch(target)
      .send({ user: { birthDate: "1990-01-01" } });

    expect(res.status).toBe(200);
    const userUpdate = fakeDb.writes.find((q) =>
      q.sql.startsWith(`update "users"`),
    );
    expect(userUpdate!.sql).toMatch(/"birth_date" = \$/);
    expect(userUpdate!.params).toContain("1990-01-01T00:00:00.000Z");
  });
});

describe("DELETE /api/v1/consultants/:id (account closure)", () => {
  const closeAccount = () =>
    fakeDb
      .once(/^update "users"/, [{ ...consultant, status: "soft_deleted" }])
      .once(/^delete from "documents"/, [])
      .once(/^update "consultant_profiles"/, [profile]);

  it("401 without a session", async () => {
    expect((await request(server).delete(target)).status).toBe(401);
  });

  it("403 for a consultant closing someone else's account", async () => {
    signInAs("consultant", { id: ids.otherConsultant });
    const res = await request(server).delete(target);
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("403 for a student, even on their own id", async () => {
    signInAs("student");
    const res = await request(server).delete(`${base}/${ids.student}`);
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("400 on a non-uuid id for an admin", async () => {
    signInAs("admin");
    expect((await request(server).delete(`${base}/nope`)).status).toBe(400);
  });

  it("a consultant can close their own account", async () => {
    signInAs("consultant");
    closeAccount();

    const res = await request(server).delete(target);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user: { ...consultant, status: "soft_deleted" },
      profile,
    });
    const [userUpdate] = fakeDb.writes;
    expect(userUpdate!.params).toEqual(
      expect.arrayContaining([
        "soft_deleted",
        ids.consultant,
        "consultant",
        "deleted",
      ]),
    );
    expect(
      fakeDb.writes.map((q) => q.sql.split(" ").slice(0, 3).join(" ")),
    ).toEqual([
      'update "users" set',
      'delete from "sessions"',
      'delete from "push_subscriptions"',
      'delete from "documents"',
      'update "consultant_profiles" set',
    ]);
  });

  it("an admin can close any consultant's account", async () => {
    signInAs("admin");
    closeAccount();
    const res = await request(server).delete(target);
    expect(res.status).toBe(200);
    expect(fakeDb.writes[0]!.params).toContain(ids.consultant);
  });

  it("404 (nothing else written) when no live consultant matches", async () => {
    signInAs("admin");
    const res = await request(server).delete(target);
    expect(res.status).toBe(404);
    expect(fakeDb.writes).toHaveLength(1);
  });
});

describe("DELETE /api/v1/consultants/:id/permanent", () => {
  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    expect(
      (await request(server).delete(`${base}/nope/permanent`)).status,
    ).toBe(400);
  });

  it("anonymises the consultant and removes their profile", async () => {
    signInAs("admin");
    const anonymised = { ...consultant, status: "deleted" };
    fakeDb.once(/^update "users"/, [anonymised]);

    const res = await request(server).delete(`${target}/permanent`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual(anonymised);
    expect(fakeDb.writes[0]!.params).toEqual(
      expect.arrayContaining([
        "Deleted User",
        `deleted+${ids.consultant}@deleted.invalid`,
        ids.consultant,
        "consultant",
      ]),
    );
    expect(fakeDb.writes.map((q) => q.sql.split(" ")[2])).toEqual(
      expect.arrayContaining([
        '"accounts"',
        '"sessions"',
        '"consultant_profiles"',
      ]),
    );
    expect(fakeDb.find(/student_profiles/)).toHaveLength(0);
  });

  it("404 for an unknown consultant", async () => {
    signInAs("admin");
    const res = await request(server).delete(`${target}/permanent`);
    expect(res.status).toBe(404);
    expect(fakeDb.writes).toHaveLength(1);
  });
});

describe("status changes", () => {
  it("400 on a non-uuid id", async () => {
    signInAs("admin");
    expect((await request(server).post(`${base}/x/deactivate`)).status).toBe(
      400,
    );
  });

  it("deactivates an active consultant", async () => {
    signInAs("admin");
    fakeDb.queue(consultant, [{ ...consultant, status: "inactive" }]);

    const res = await request(server).post(`${target}/deactivate`);

    expect(res.status).toBe(200);
    expect(res.body.status).toBe("inactive");
    expect(fakeDb.queries[0]!.params).toEqual(
      expect.arrayContaining([ids.consultant, "active"]),
    );
    expect(fakeDb.writes[0]!.params.slice(1)).toEqual([
      "inactive",
      ids.consultant,
    ]);
  });

  it.each([undefined, { ...consultant, role: "student" }])(
    "deactivate 404s (no write) for %j",
    async (found) => {
      signInAs("admin");
      if (found) fakeDb.queue(found);
      const res = await request(server).post(`${target}/deactivate`);
      expect(res.status).toBe(404);
      expect(fakeDb.writes).toHaveLength(0);
    },
  );

  it("activates an inactive consultant", async () => {
    signInAs("admin");
    fakeDb.queue({ ...consultant, status: "inactive" }, [consultant]);

    const res = await request(server).post(`${target}/activate`);

    expect(res.status).toBe(200);
    expect(fakeDb.queries[0]!.params).toEqual(
      expect.arrayContaining([ids.consultant, "inactive"]),
    );
    expect(fakeDb.writes[0]!.params.slice(1)).toEqual([
      "active",
      ids.consultant,
    ]);
  });

  it.each([undefined, { ...consultant, role: "admin" }])(
    "activate 404s (no write) for %j",
    async (found) => {
      signInAs("admin");
      if (found) fakeDb.queue(found);
      const res = await request(server).post(`${target}/activate`);
      expect(res.status).toBe(404);
      expect(fakeDb.writes).toHaveLength(0);
    },
  );
});

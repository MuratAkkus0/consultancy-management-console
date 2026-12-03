// Countries vocabulary: any authenticated, active user may read the active
// countries, ordered by Turkish name. The DB is the SQL-recording fake.
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);

import { fakeDb } from "../../test/fake-db.js";
import { signInAs, signOut } from "../../test/auth-session.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

beforeEach(() => {
  fakeDb.reset();
  signOut();
});

describe("GET /api/v1/countries", () => {
  it("401 without a session", async () => {
    const res = await request(server).get("/api/v1/countries");
    expect(res.status).toBe(401);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("403 for an inactive account", async () => {
    signInAs("student", { status: "inactive" });
    const res = await request(server).get("/api/v1/countries");
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each(["student", "consultant", "admin"])(
    "lists only active countries, ordered by Turkish name, for a %s",
    async (role) => {
      signInAs(role);
      const rows = [
        { id: "c1", countryCode: "DE", nameEn: "Germany", nameTr: "Almanya" },
      ];
      fakeDb.queue(rows);

      const res = await request(server).get("/api/v1/countries");

      expect(res.status).toBe(200);
      expect(res.body).toEqual(rows);
      const [q] = fakeDb.queries;
      expect(q!.sql).toMatch(/from "countries"/);
      expect(q!.sql).toMatch(/where "countriesTable"\."is_active" = \$1/);
      expect(q!.sql).toMatch(/order by "countriesTable"\."name_tr" asc/);
      expect(q!.params).toEqual([true]);
    },
  );

  it("does not select columns beyond id, code and names", async () => {
    signInAs("student");
    await request(server).get("/api/v1/countries");
    const [q] = fakeDb.queries;
    const selected = /^select (.*?) from/.exec(q!.sql)![1]!;
    expect(selected).toMatch(/"id"/);
    expect(selected).toMatch(/"country_code"/);
    expect(selected).not.toMatch(/"is_active"|"created_at"/);
  });

  it("500 without leaking the DB error", async () => {
    signInAs("student");
    fakeDb.queue(new Error("connection terminated: secret-host"));

    const res = await request(server).get("/api/v1/countries");

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Internal server error");
    expect(JSON.stringify(res.body)).not.toContain("secret-host");
  });
});

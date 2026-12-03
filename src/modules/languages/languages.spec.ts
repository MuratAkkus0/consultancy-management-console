// Languages vocabulary: any authenticated, active user may read it, ordered by
// name. The DB is the SQL-recording fake.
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

describe("GET /api/v1/languages", () => {
  it("401 without a session", async () => {
    const res = await request(server).get("/api/v1/languages");
    expect(res.status).toBe(401);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("403 for an inactive account", async () => {
    signInAs("consultant", { status: "inactive" });
    const res = await request(server).get("/api/v1/languages");
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each(["student", "consultant", "admin"])(
    "lists languages ordered by name for a %s",
    async (role) => {
      signInAs(role);
      const rows = [
        { id: "l1", name: "English" },
        { id: "l2", name: "German" },
      ];
      fakeDb.queue(rows);

      const res = await request(server).get("/api/v1/languages");

      expect(res.status).toBe(200);
      expect(res.body).toEqual(rows);
      const [q] = fakeDb.queries;
      expect(q!.sql).toMatch(/from "languages"/);
      expect(q!.sql).toMatch(/order by "languagesTable"\."name" asc/);
      expect(q!.params).toEqual([]);
    },
  );

  it("500 when the query fails", async () => {
    signInAs("student");
    fakeDb.queue(new Error("boom"));

    const res = await request(server).get("/api/v1/languages");

    expect(res.status).toBe(500);
    expect(res.body.error).toBe("Internal server error");
  });
});

import { describe, expect, it, vi } from "vitest";
import request from "supertest";

// env is parsed once at import, so the switch must be set before ./app loads.
vi.hoisted(() => {
  process.env.AUTH_SIGNUP_ENABLED = "false";
});
vi.mock("../db/db.js", async () =>
  (await import("../test/fake-db.js")).fakeDbModule(),
);

import { fakeDb } from "../test/fake-db.js";
import { app } from "../app.js";

const body = {
  email: "new.user@example.com",
  password: "a-long-test-password",
  name: "New User",
  firstName: "New",
  lastName: "User",
};

describe("AUTH_SIGNUP_ENABLED=false", () => {
  it.each([
    "/api/auth/sign-up/email",
    "/api/auth/Sign-Up/email",
    "/api/auth/sign%2Dup/email",
    "/api/auth/sign-up/",
  ])("refuses POST %s and creates no user", async (path) => {
    const before = fakeDb.queries.length;
    const res = await request(app).post(path).send(body);
    expect(res.status).toBe(403);
    expect(fakeDb.queries.slice(before)).toEqual([]);
  });

  it("leaves other auth routes to better-auth", async () => {
    const res = await request(app).get("/api/auth/ok");
    expect(res.status).not.toBe(403);
  });
});

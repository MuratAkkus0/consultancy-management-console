import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../app.js";

// Kept in its own file: it spends the whole general budget for the test IP,
// which would starve any other auth test in the same module instance.
const GENERAL_LIMIT = 100;

describe("general auth rate limit", () => {
  it("caps all /api/auth/* traffic at 100 requests per window", async () => {
    for (let i = 0; i < GENERAL_LIMIT; i++) {
      const res = await request(app).get("/api/auth/ok");
      expect(res.status).not.toBe(429);
    }

    const blocked = await request(app).get("/api/auth/ok");
    expect(blocked.status).toBe(429);

    // The ceiling covers every auth endpoint, not just the one that hit it.
    const other = await request(app).post("/api/auth/sign-out");
    expect(other.status).toBe(429);
  });

  it("leaves non-auth routes alone", async () => {
    const res = await request(app).get("/health");
    expect(res.status).toBe(200);
  });
});

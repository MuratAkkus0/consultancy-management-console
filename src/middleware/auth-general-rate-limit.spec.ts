import { createServer, type Server } from "node:http";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../app.js";

// Kept in its own file: it spends the whole general budget for the test IP,
// which would starve any other auth test in the same module instance.
const GENERAL_LIMIT = 100;

// One server for the whole file, bound to the address supertest dials.
// `request(app)` would open a fresh server per request on the wildcard
// address (port 0) and then dial 127.0.0.1; over 100+ listen/close cycles that
// occasionally ended in ECONNRESET / "socket hang up" before the limiter was
// even reached (AKK-195). Every request still comes from 127.0.0.1, so they
// all share one rate-limit key, as before.
let server: Server;

beforeAll(async () => {
  server = createServer(app);
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", resolve),
  );
});

afterAll(async () => {
  await new Promise<void>((resolve, reject) =>
    server.close((err) => (err ? reject(err) : resolve())),
  );
});

describe("general auth rate limit", () => {
  it("caps all /api/auth/* traffic at 100 requests per window", async () => {
    for (let i = 0; i < GENERAL_LIMIT; i++) {
      const res = await request(server).get("/api/auth/ok");
      expect(res.status).not.toBe(429);
    }

    const blocked = await request(server).get("/api/auth/ok");
    expect(blocked.status).toBe(429);

    // The ceiling covers every auth endpoint, not just the one that hit it.
    const other = await request(server).post("/api/auth/sign-out");
    expect(other.status).toBe(429);
  });

  it("leaves non-auth routes alone", async () => {
    const res = await request(server).get("/health");
    expect(res.status).toBe(200);
  });
});

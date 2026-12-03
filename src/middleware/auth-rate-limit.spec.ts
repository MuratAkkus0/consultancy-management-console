import { describe, expect, it } from "vitest";
import request from "supertest";
import { app } from "../app.js";

// Every request comes from the same loopback IP, and each sensitive endpoint
// has its own budget, so each test starts from an untouched counter.
const STRICT_LIMIT = 10;

const exhaust = async (method: "get" | "post", path: string) => {
  for (let i = 0; i < STRICT_LIMIT; i++) {
    const res = await request(app)[method](path).send({});
    expect(res.status).not.toBe(429);
  }
  return request(app)[method](path).send({});
};

describe("sensitive auth rate limits", () => {
  it("answers the 11th POST /api/auth/reset-password with 429", async () => {
    const res = await exhaust("post", "/api/auth/reset-password");
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ error: "Too many attempts, try again later." });
  });

  it("answers the 11th POST /api/auth/send-verification-email with 429", async () => {
    const res = await exhaust("post", "/api/auth/send-verification-email");
    expect(res.status).toBe(429);
  });

  it("answers the 11th POST /api/auth/change-password with 429", async () => {
    const res = await exhaust("post", "/api/auth/change-password");
    expect(res.status).toBe(429);
  });

  it("answers the 11th GET /api/auth/verify-email with 429", async () => {
    const res = await exhaust("get", "/api/auth/verify-email?token=x");
    expect(res.status).toBe(429);
  });
});

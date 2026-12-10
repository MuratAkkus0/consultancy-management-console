// AKK-809: the passport-number reveal budget is per signed-in user, not per IP.
import express from "express";
import request from "supertest";
import { describe, expect, it } from "vitest";
import { createActorLimiter } from "./rate-limit.middleware.js";

const appFor = () => {
  const app = express();
  app.use((req, _res, next) => {
    req.user = { id: String(req.headers["x-user"]) } as never;
    next();
  });
  app.get("/r", createActorLimiter(2, 60_000), (_req, res) => {
    res.json({ ok: true });
  });
  return app;
};

describe("createActorLimiter", () => {
  it("blocks the third call of one user but not another user on the same IP", async () => {
    const app = appFor();
    const get = (user: string) => request(app).get("/r").set("x-user", user);

    expect((await get("a")).status).toBe(200);
    expect((await get("a")).status).toBe(200);
    expect((await get("a")).status).toBe(429);
    expect((await get("b")).status).toBe(200);
  });
});

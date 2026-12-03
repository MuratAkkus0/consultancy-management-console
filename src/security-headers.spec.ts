import { afterAll, beforeAll, describe, expect, test, vi } from "vitest";
import type { Express } from "express";
import request from "supertest";

// env.ts parses process.env once at import time, so each NODE_ENV needs a
// fresh module graph.
const loadApp = async (nodeEnv: "production" | "development") => {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", nodeEnv);
  const { app } = await import("./app.js");
  return app;
};

let prodApp: Express;
let devApp: Express;

// The first import of the app graph is slow on a cold cache.
beforeAll(async () => {
  prodApp = await loadApp("production");
  devApp = await loadApp("development");
}, 120_000);

afterAll(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

describe("security headers (production config)", () => {
  test("GET /health carries helmet headers and no X-Powered-By", async () => {
    const app = prodApp;
    const res = await request(app).get("/health");

    expect(res.status).toBe(200);
    expect(res.headers["strict-transport-security"]).toMatch(/max-age=\d+/);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-frame-options"]).toBe("SAMEORIGIN");
    expect(res.headers["content-security-policy"]).toContain(
      "frame-ancestors 'self'",
    );
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });

  test("error responses also carry the headers", async () => {
    const app = prodApp;
    const res = await request(app).get("/does-not-exist");

    expect(res.status).toBe(404);
    expect(res.headers["x-content-type-options"]).toBe("nosniff");
    expect(res.headers["x-powered-by"]).toBeUndefined();
  });
});

describe("Swagger UI exposure", () => {
  test("is not mounted in production", async () => {
    const app = prodApp;

    const page = await request(app).get("/swagger-ui/");
    expect(page.status).toBe(404);
    expect(page.text).not.toContain("swagger-ui");

    const init = await request(app).get("/swagger-ui/swagger-ui-init.js");
    expect(init.status).toBe(404);
  });

  test("is still served in development", async () => {
    const app = devApp;

    const page = await request(app).get("/swagger-ui/");
    expect(page.status).toBe(200);
    expect(page.text).toContain("swagger-ui");

    // The UI boots from an external script, which the default CSP
    // (script-src 'self') allows; inline scripts are not needed.
    const init = await request(app).get("/swagger-ui/swagger-ui-init.js");
    expect(init.status).toBe(200);
    expect(page.headers["content-security-policy"]).toContain(
      "script-src 'self'",
    );
  });
});

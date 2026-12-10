// GET /health/storage (AKK-810): state only, nothing that identifies the
// firm's account.
import request from "supertest";
import { afterEach, describe, expect, it, vi } from "vitest";

afterEach(() => {
  vi.unstubAllEnvs();
  vi.resetModules();
});

// The first import of the app graph is slow on a cold cache.
vi.setConfig({ testTimeout: 60_000 });

describe("GET /health/storage", () => {
  it("reports own mode and ok by default; /health is unchanged", async () => {
    vi.resetModules();
    const { app } = await import("./app.js");

    const res = await request(app).get("/health/storage");

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      mode: "own",
      state: "ok",
      reason: null,
      revokedSince: null,
      alert: false,
    });
    expect((await request(app).get("/health")).text).toBe("ok");
  });

  it("shows the revoked state without bucket, role, account id or ExternalId", async () => {
    vi.resetModules();
    const env = {
      STORAGE_MODE: "firm",
      FIRM_S3_BUCKET: "firm-docs-bucket",
      FIRM_S3_ROLE_ARN: "arn:aws:iam::123456789012:role/cmp-firm-access",
      FIRM_S3_EXTERNAL_ID: "e".repeat(40),
      FIRM_BROKER_ACCESS_KEY_ID: "AKIABROKER",
      FIRM_BROKER_SECRET_ACCESS_KEY: "broker-secret",
    };
    for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);
    const { app } = await import("./app.js");
    const { storageHealth } = await import("./lib/storage.js");
    storageHealth.probeFailed("assume_denied");
    storageHealth.probeFailed("assume_denied");

    const res = await request(app).get("/health/storage");

    expect(res.body).toMatchObject({
      mode: "firm",
      state: "revoked",
      reason: "assume_denied",
      alert: false,
    });
    expect(typeof res.body.revokedSince).toBe("string");
    const text = JSON.stringify(res.body);
    for (const secret of ["firm-docs-bucket", "123456789012", "e".repeat(40), "broker-secret", "AKIABROKER"]) {
      expect(text).not.toContain(secret);
    }
  });
});

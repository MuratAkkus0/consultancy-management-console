// Admin storage banner API (AKK-820): admin-only, state for ok/degraded/
// revoked, and nothing that identifies the firm's bucket or account.
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);

const env = {
  STORAGE_MODE: "firm",
  FIRM_S3_BUCKET: "firm-docs-bucket",
  FIRM_S3_ROLE_ARN: "arn:aws:iam::123456789012:role/cmp-firm-access",
  FIRM_S3_EXTERNAL_ID: "e".repeat(40),
  FIRM_BROKER_ACCESS_KEY_ID: "AKIABROKER",
  FIRM_BROKER_SECRET_ACCESS_KEY: "broker-secret",
};
for (const [k, v] of Object.entries(env)) vi.stubEnv(k, v);

import { fakeDb } from "../../test/fake-db.js";
import { signInAs, signOut } from "../../test/auth-session.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const { storageHealth } = await import("../../lib/storage.js");
const server = listen(app);
const URL = "/api/v1/admin/storage-status";

beforeEach(() => {
  fakeDb.reset();
  signOut();
  storageHealth.probeSucceeded();
});

describe("GET /api/v1/admin/storage-status", () => {
  it("401 without a session, 403 for non-admins", async () => {
    expect((await request(server).get(URL)).status).toBe(401);
    signInAs("student");
    expect((await request(server).get(URL)).status).toBe(403);
    signInAs("consultant");
    expect((await request(server).get(URL)).status).toBe(403);
  });

  it("healthy: state ok, no reason, nothing pending", async () => {
    signInAs("admin");
    fakeDb.queue([{ n: 0 }]);
    const res = await request(server).get(URL);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      state: "ok",
      reason: null,
      pendingDeletions: 0,
    });
  });

  it("degraded after one refused probe", async () => {
    signInAs("admin");
    storageHealth.probeFailed("assume_denied");
    fakeDb.queue([{ n: 0 }]);
    const res = await request(server).get(URL);
    expect(res.body).toMatchObject({
      state: "degraded",
      reason: "assume_denied",
    });
  });

  it("revoked with the number of deletions waiting; payload has no ARN, bucket or account id", async () => {
    signInAs("admin");
    storageHealth.probeFailed("assume_denied");
    storageHealth.probeFailed("assume_denied");
    fakeDb.queue([{ n: 3 }]);

    const res = await request(server).get(URL);

    expect(res.body).toMatchObject({
      mode: "firm",
      state: "revoked",
      reason: "assume_denied",
      pendingDeletions: 3,
    });
    expect(Object.keys(res.body).sort()).toEqual([
      "mode",
      "pendingDeletions",
      "reason",
      "since",
      "state",
    ]);
    const text = JSON.stringify(res.body);
    for (const secret of [
      "firm-docs-bucket",
      "arn:aws",
      "123456789012",
      "cmp-firm-access",
      ...Object.values(env).slice(3),
    ]) {
      expect(text).not.toContain(secret);
    }
    const [q] = fakeDb.queries;
    expect(q!.sql).toMatch(/s3_deletion_queues/);
    expect(q!.params).toContain("storage_unavailable");
  });
});

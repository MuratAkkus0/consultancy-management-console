// Firm mode (AKK-810): STS and S3 are mocked, no AWS call is made. The
// presigned POST is signed locally with the (fake) temporary credentials.
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { AssumeRoleCommand, STSClient } from "@aws-sdk/client-sts";
import { mockClient } from "aws-sdk-client-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const s3Mock = mockClient(S3Client);
const stsMock = mockClient(STSClient);

const FIRM_BUCKET = "firm-docs-bucket";
const ROLE_ARN = "arn:aws:iam::123456789012:role/cmp-firm-access";
const EXTERNAL_ID = "e".repeat(40);
const MAX = 10 * 1024 * 1024;

const firmEnv = {
  STORAGE_MODE: "firm",
  FIRM_S3_BUCKET: FIRM_BUCKET,
  FIRM_S3_REGION: "eu-central-1",
  FIRM_S3_ROLE_ARN: ROLE_ARN,
  FIRM_S3_EXTERNAL_ID: EXTERNAL_ID,
  FIRM_BROKER_ACCESS_KEY_ID: "AKIABROKERBROKERBROK",
  FIRM_BROKER_SECRET_ACCESS_KEY: "broker-secret",
};

const accessDenied = () =>
  Object.assign(new Error("not authorized to perform sts:AssumeRole on " + ROLE_ARN), {
    name: "AccessDenied",
    $metadata: { httpStatusCode: 403 },
  });

const creds = (n: number, expiresInMs = 3_600_000) => ({
  Credentials: {
    AccessKeyId: `ASIATEMP${n}`.padEnd(20, "X"),
    SecretAccessKey: `temp-secret-${n}`,
    SessionToken: `token-${n}`,
    Expiration: new Date(Date.now() + expiresInMs),
  },
});

const load = async (env: Record<string, string | undefined> = firmEnv) => {
  vi.resetModules();
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  const storageMod = await import("./storage.js");
  const probeMod = await import("./storage-probe.js");
  return { ...storageMod, probe: probeMod.probeFirmStorage };
};

const postFields = async (s: Awaited<ReturnType<typeof load>>) =>
  (await s.storage.getUploadUrl("private/students/s1/documents/p.pdf", "application/pdf", MAX, FIRM_BUCKET)).upload;

beforeEach(() => {
  s3Mock.reset();
  stsMock.reset();
  stsMock.on(AssumeRoleCommand).resolves(creds(1));
  s3Mock.on(PutObjectCommand).resolves({});
  s3Mock.on(GetObjectCommand).resolves({});
  s3Mock.on(DeleteObjectCommand).resolves({});
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("firm mode assume-role", () => {
  it("assumes the role with the ExternalId and signs with the session credentials", async () => {
    const s = await load();

    const upload = await postFields(s);

    const calls = stsMock.commandCalls(AssumeRoleCommand);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.args[0].input).toMatchObject({
      RoleArn: ROLE_ARN,
      ExternalId: EXTERNAL_ID,
      DurationSeconds: 3600,
    });
    expect(upload.fields["X-Amz-Credential"]).toContain("ASIATEMP1");
    expect(upload.fields["X-Amz-Security-Token"]).toBe("token-1");
    expect(upload.url).toContain(FIRM_BUCKET);
  });

  it("documentsBucket is the firm bucket in firm mode and null in own mode", async () => {
    expect((await load()).storage.documentsBucket()).toBe(FIRM_BUCKET);
    expect(
      (await load({ ...firmEnv, STORAGE_MODE: "own" })).storage.documentsBucket(),
    ).toBeNull();
  });

  it("keeps the presigned POST policy pinned in firm mode", async () => {
    const s = await load();
    const key = "private/students/s1/documents/p.pdf";

    const { fields } = await postFields(s);

    const policy = JSON.parse(Buffer.from(fields.Policy!, "base64").toString("utf8")) as {
      conditions: unknown[];
    };
    expect(policy.conditions).toEqual(
      expect.arrayContaining([
        { bucket: FIRM_BUCKET },
        { key },
        ["content-length-range", 1, MAX],
        ["eq", "$Content-Type", "application/pdf"],
        ["eq", "$x-amz-server-side-encryption", "AES256"],
      ]),
    );
    expect(fields["x-amz-server-side-encryption"]).toBe("AES256");
    expect(fields).not.toHaveProperty("x-amz-server-side-encryption-aws-kms-key-id");
  });

  it("caches the session and refreshes it when under 5 minutes are left (fake clock)", async () => {
    vi.useFakeTimers({ now: new Date("2026-12-10T10:00:00Z"), toFake: ["Date"] });
    let n = 0;
    stsMock.on(AssumeRoleCommand).callsFake(() => creds(++n));
    const s = await load();

    await postFields(s);
    await postFields(s);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(1);

    vi.setSystemTime(new Date("2026-12-10T10:54:00Z")); // 6 min left
    await postFields(s);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(1);

    vi.setSystemTime(new Date("2026-12-10T10:56:00Z")); // 4 min left
    const upload = await postFields(s);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
    expect(upload.fields["X-Amz-Security-Token"]).toBe("token-2");
  });

  it("makes one AssumeRole for concurrent requests", async () => {
    const s = await load();
    await Promise.all([postFields(s), postFields(s), postFields(s)]);
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(1);
  });
});

describe("row-bucket routing", () => {
  it("sends null and own-bucket rows to our bucket with our credentials", async () => {
    const s = await load();
    s3Mock.on(HeadObjectCommand).resolves({ ContentLength: 1 });

    await s.storage.headObject("k1", null);
    await s.storage.headObject("k2");
    await s.storage.deleteObject("k3", "ci-bucket");

    expect(s3Mock.commandCalls(HeadObjectCommand).map((c) => c.args[0].input.Bucket)).toEqual(["ci-bucket", "ci-bucket"]);
    expect(s3Mock.commandCalls(DeleteObjectCommand)[0]!.args[0].input.Bucket).toBe("ci-bucket");
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(0);
  });

  it("sends firm rows to the firm bucket", async () => {
    const s = await load();
    s3Mock.on(HeadObjectCommand).rejects(new NotFound({ message: "", $metadata: {} }));

    await expect(s.storage.headObject("k", FIRM_BUCKET)).resolves.toEqual({ exists: false });
    await s.storage.deleteObject("k", FIRM_BUCKET);

    expect(s3Mock.commandCalls(HeadObjectCommand)[0]!.args[0].input.Bucket).toBe(FIRM_BUCKET);
    expect(s3Mock.commandCalls(DeleteObjectCommand)[0]!.args[0].input.Bucket).toBe(FIRM_BUCKET);
  });

  it("rejects a bucket that is neither ours nor the firm's", async () => {
    const s = await load();
    await expect(s.storage.headObject("k", "attacker-bucket")).rejects.toThrow("allow-list");
    await expect(s.storage.deleteObject("k", "attacker-bucket")).rejects.toThrow("allow-list");
    expect(s3Mock.calls()).toHaveLength(0);
  });

  it("does not know a firm bucket when none is configured", async () => {
    const s = await load({ STORAGE_MODE: undefined, FIRM_S3_BUCKET: undefined, FIRM_S3_ROLE_ARN: undefined, FIRM_S3_EXTERNAL_ID: undefined, FIRM_BROKER_ACCESS_KEY_ID: undefined, FIRM_BROKER_SECRET_ACCESS_KEY: undefined, FIRM_S3_REGION: undefined });
    await expect(s.storage.headObject("k", FIRM_BUCKET)).rejects.toThrow("allow-list");
  });
});

describe("revocation, degradation and recovery", () => {
  it("is revoked only after two consecutive AccessDenied probes, then answers 503 without calling AWS", async () => {
    stsMock.on(AssumeRoleCommand).rejects(accessDenied());
    const s = await load();

    await s.probe();
    expect(s.storageHealth.state()).toBe("degraded");
    await s.probe();
    expect(s.storageHealth.state()).toBe("revoked");

    const stsCalls = stsMock.calls().length;
    const err = await postFields(s).catch((e: unknown) => e);
    expect(err).toMatchObject({ status: 503, code: "STORAGE_UNAVAILABLE", expose: true });
    const body = JSON.stringify({ message: (err as Error).message, ...(err as object) });
    expect(body).not.toContain(FIRM_BUCKET);
    expect(body).not.toContain("123456789012");
    expect(body).not.toContain(EXTERNAL_ID);
    await expect(s.storage.getDownloadUrl("k", "f.pdf", FIRM_BUCKET)).rejects.toMatchObject({ status: 503 });
    await expect(s.storage.headObject("k", FIRM_BUCKET)).rejects.toMatchObject({ status: 503 });
    expect(() => s.storage.assertAvailable(FIRM_BUCKET)).toThrow();
    expect(stsMock.calls()).toHaveLength(stsCalls);
    expect(s3Mock.commandCalls(HeadObjectCommand)).toHaveLength(0);
  });

  it("never falls back to our bucket while revoked", async () => {
    stsMock.on(AssumeRoleCommand).rejects(accessDenied());
    const s = await load();
    await s.probe();
    await s.probe();

    await expect(s.storage.deleteObject("k", FIRM_BUCKET)).rejects.toMatchObject({ status: 503 });

    expect(s3Mock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
    // our own bucket keeps working
    await s.storage.deleteObject("k", null);
    expect(s3Mock.commandCalls(DeleteObjectCommand)[0]!.args[0].input.Bucket).toBe("ci-bucket");
  });

  it("a denied request turns the state degraded (not revoked) and answers a generic 503", async () => {
    stsMock.on(AssumeRoleCommand).rejects(accessDenied());
    const s = await load();

    await expect(postFields(s)).rejects.toMatchObject({ status: 503, code: "STORAGE_UNAVAILABLE" });
    await expect(postFields(s)).rejects.toMatchObject({ status: 503 });

    expect(s.storageHealth.state()).toBe("degraded");
  });

  it("S3 refusing after a successful AssumeRole is degraded with its own reason, not revoked", async () => {
    s3Mock.on(PutObjectCommand).rejects(accessDenied());
    const s = await load();

    await s.probe();
    await s.probe();

    expect(s.storageHealth.status()).toMatchObject({ state: "degraded", reason: "policy_denied" });
  });

  it("a transient error is degraded, and requests are retried", async () => {
    stsMock.on(AssumeRoleCommand).rejectsOnce(Object.assign(new Error("boom"), { name: "ServiceUnavailable", $metadata: { httpStatusCode: 503 } })).resolves(creds(2));
    const s = await load();

    await s.probe();
    expect(s.storageHealth.status()).toMatchObject({ state: "degraded", reason: "transient" });

    const upload = await postFields(s); // not blocked: tried again, STS answers
    expect(upload.fields["X-Amz-Security-Token"]).toBe("token-2");
  });

  it("recovers automatically after the firm re-grants access", async () => {
    stsMock.on(AssumeRoleCommand).rejects(accessDenied());
    const s = await load();
    await s.probe();
    await s.probe();
    expect(s.storageHealth.state()).toBe("revoked");

    stsMock.on(AssumeRoleCommand).resolves(creds(3));
    await s.probe();

    expect(s.storageHealth.status()).toMatchObject({ state: "ok", reason: null });
    expect((await postFields(s)).fields["X-Amz-Security-Token"]).toBe("token-3");
    const keys = s3Mock.commandCalls(PutObjectCommand).map((c) => c.args[0].input.Key);
    expect(keys.every((k) => k?.startsWith("private/_probe/"))).toBe(true);
  });

  it("a successful probe puts, gets and deletes under private/_probe/", async () => {
    const s = await load();
    await s.probe();

    expect(s.storageHealth.state()).toBe("ok");
    const put = s3Mock.commandCalls(PutObjectCommand)[0]!.args[0].input;
    expect(put.Bucket).toBe(FIRM_BUCKET);
    expect(put.Key).toMatch(/^private\/_probe\//);
    expect(s3Mock.commandCalls(GetObjectCommand)[0]!.args[0].input.Key).toBe(put.Key);
    expect(s3Mock.commandCalls(DeleteObjectCommand)[0]!.args[0].input.Key).toBe(put.Key);
  });

  it("the probe forces a fresh AssumeRole so a deleted role is seen within one interval", async () => {
    const s = await load();
    await postFields(s);
    await s.probe();
    expect(stsMock.commandCalls(AssumeRoleCommand)).toHaveLength(2);
  });
});

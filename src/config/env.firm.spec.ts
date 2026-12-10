// STORAGE_MODE / FIRM_* validation (AKK-810). env.ts parses process.env once
// at import, so each case stubs the environment and re-imports it.
import { afterEach, describe, expect, it, vi } from "vitest";

const base = {
  NODE_ENV: "test",
  APP_WEB_URL: "http://localhost:3000",
  APP_WEB_HOST: "localhost",
  DATABASE_URL: "postgresql://ci:ci@127.0.0.1:1/ci",
  AWS_STUDENT_DOCUMENTS_BUCKET_NAME: "bucket",
  AWS_REGION: "eu-central-1",
  AWS_REDIS_URL: "redis://127.0.0.1:1",
  AWS_ACCESS_KEY_ID: "id",
  AWS_SECRET_ACCESS_KEY: "secret",
  BETTER_AUTH_SECRET: "x".repeat(32),
  BETTER_AUTH_URL: "http://localhost:3001",
  ALLOWED_ORIGINS: "http://localhost:3000",
  TRUSTED_PROXY_HOPS: "0",
};
const FIRM_KEYS = [
  "STORAGE_MODE",
  "FIRM_S3_BUCKET",
  "FIRM_S3_REGION",
  "FIRM_S3_ROLE_ARN",
  "FIRM_S3_EXTERNAL_ID",
  "FIRM_BROKER_ACCESS_KEY_ID",
  "FIRM_BROKER_SECRET_ACCESS_KEY",
];
const firm = {
  STORAGE_MODE: "firm",
  FIRM_S3_BUCKET: "firm-docs",
  FIRM_S3_REGION: "eu-central-1",
  FIRM_S3_ROLE_ARN: "arn:aws:iam::123456789012:role/cmp-firm-access",
  FIRM_S3_EXTERNAL_ID: "e".repeat(32),
  FIRM_BROKER_ACCESS_KEY_ID: "AKIABROKER",
  FIRM_BROKER_SECRET_ACCESS_KEY: "broker-secret",
};

const load = async (over: Record<string, string | undefined> = {}) => {
  vi.resetModules();
  for (const key of FIRM_KEYS) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({ ...base, ...over })) {
    vi.stubEnv(key, value);
  }
  const exit = vi
    .spyOn(process, "exit")
    .mockImplementation((() => {
      throw new Error("exit");
    }));
  const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  try {
    const env = (await import("./env.js")).env;
    return { env, errors: "" };
  } catch {
    return { env: undefined, errors: errors.mock.calls.flat().join("\n"), exit };
  }
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("STORAGE_MODE and FIRM_* settings", () => {
  it("defaults to own mode with no firm settings (no behaviour change)", async () => {
    const { env } = await load();
    expect(env).toMatchObject({ STORAGE_MODE: "own" });
    expect(env?.FIRM_S3_BUCKET).toBeUndefined();
  });

  it("accepts a complete firm set", async () => {
    const { env } = await load(firm);
    expect(env).toMatchObject({ STORAGE_MODE: "firm", FIRM_S3_REGION: "eu-central-1" });
  });

  it("firm mode without the settings fails startup and names each missing one", async () => {
    const { env, errors } = await load({ STORAGE_MODE: "firm" });
    expect(env).toBeUndefined();
    expect(errors).toContain("FIRM_S3_BUCKET");
    expect(errors).toContain("FIRM_S3_ROLE_ARN");
    expect(errors).toContain("FIRM_BROKER_ACCESS_KEY_ID");
  });

  it("a partial FIRM_* set is rejected even in own mode", async () => {
    const { env, errors } = await load({ FIRM_S3_BUCKET: "firm-docs" });
    expect(env).toBeUndefined();
    expect(errors).toContain("FIRM_S3_ROLE_ARN");
  });

  it("a complete firm set in own mode is allowed (migrated rows stay readable)", async () => {
    const { env } = await load({ ...firm, STORAGE_MODE: "own" });
    expect(env).toMatchObject({ STORAGE_MODE: "own", FIRM_S3_BUCKET: "firm-docs" });
  });

  it.each(["us-east-1", "ap-south-1", "EU-CENTRAL-1", "eu-central"])(
    "rejects the region %s (EU allow-list)",
    async (region) => {
      const { env, errors } = await load({ ...firm, FIRM_S3_REGION: region });
      expect(env).toBeUndefined();
      expect(errors).toContain("FIRM_S3_REGION");
    },
  );

  it("defaults the region to eu-central-1 in config", async () => {
    const { env } = await load({ ...firm, FIRM_S3_REGION: undefined });
    expect(env?.FIRM_S3_REGION).toBeUndefined();
    vi.resetModules();
    const { config } = await import("./config.js");
    expect(config.storage.firm?.region).toBe("eu-central-1");
  });

  it("requires an ExternalId of at least 32 characters and never echoes it", async () => {
    const short = "s".repeat(31);
    const { env, errors } = await load({ ...firm, FIRM_S3_EXTERNAL_ID: short });
    expect(env).toBeUndefined();
    expect(errors).toContain("FIRM_S3_EXTERNAL_ID");
    expect(errors).not.toContain(short);
  });

  it.each([
    ["FIRM_S3_ROLE_ARN", "arn:aws:iam::123:role/x"],
    ["FIRM_S3_ROLE_ARN", "not-an-arn"],
    ["FIRM_S3_BUCKET", "UPPER_case"],
  ])("rejects an invalid %s", async (key, value) => {
    const { env } = await load({ ...firm, [key]: value });
    expect(env).toBeUndefined();
  });

  it("keeps the broker credentials apart from the own-bucket credentials", async () => {
    vi.resetModules();
    for (const [k, v] of Object.entries({ ...base, ...firm })) vi.stubEnv(k, v);
    const { config } = await import("./config.js");
    expect(config.storage.firm?.brokerCredentials.accessKeyId).toBe("AKIABROKER");
    expect(config.s3.credentials.accessKeyId).toBe("id");
  });
});

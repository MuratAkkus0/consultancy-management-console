// env.ts parses process.env once at import time, so each case stubs the
// environment and re-imports the module.
import { afterEach, describe, expect, it, vi } from "vitest";

const valid = {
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

// Every key the schema knows, so a value from the outer shell cannot leak in.
const ALL_KEYS = [
  ...Object.keys(valid),
  "APP_PORT",
  "APP_LISTEN_HOST",
  "APP_NAME",
  "SUPPORT_EMAIL",
  "SUPPORT_PHONE",
  "EMAIL_LOGO_URL",
  "APP_DEFAULT_LANGUAGE",
  "DATABASE_SSL_CA",
  "S3_SSE_ALGORITHM",
  "S3_SSE_KMS_KEY_ID",
  "SEED_ADMIN_EMAIL",
  "SEED_ADMIN_PASSWORD",
  "S3_DELETION_WORKER_ENABLED",
  "LOG_LEVEL",
  "RATE_LIMIT_WINDOW_MS",
  "RATE_LIMIT_MAX",
  "SMTP_HOST",
  "SMTP_PORT",
  "SMTP_USER",
  "SMTP_PASS",
  "SMTP_FROM",
  "SMTP_SECURE",
  "VAPID_PUBLIC_KEY",
  "VAPID_PRIVATE_KEY",
  "VAPID_SUBJECT",
  "PASSPORT_ENC_KEY",
  "PASSPORT_ENC_KEY_ID",
  "PASSPORT_ENC_PREVIOUS_KEYS",
  "PASSPORT_REVEAL_LIMIT_PER_HOUR",
];

const loadEnv = async (over: Record<string, string | undefined> = {}) => {
  vi.resetModules();
  for (const key of ALL_KEYS) vi.stubEnv(key, undefined);
  for (const [key, value] of Object.entries({ ...valid, ...over })) {
    vi.stubEnv(key, value);
  }
  return (await import("./env.js")).env;
};

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe("env", () => {
  it("applies defaults for optional settings", async () => {
    const env = await loadEnv();

    expect(env).toMatchObject({
      APP_PORT: 3001,
      APP_LISTEN_HOST: "127.0.0.1",
      APP_NAME: "Consultancy Console",
      APP_DEFAULT_LANGUAGE: "tr",
      S3_SSE_ALGORITHM: "AES256",
      S3_DELETION_WORKER_ENABLED: true,
      LOG_LEVEL: "info",
      RATE_LIMIT_WINDOW_MS: 60_000,
      RATE_LIMIT_MAX: 100,
      TRUSTED_PROXY_HOPS: 0,
      SMTP_SECURE: true,
    });
  });

  it("lets APP_LISTEN_HOST open the server beyond loopback", async () => {
    const env = await loadEnv({ APP_LISTEN_HOST: "0.0.0.0" });
    expect(env.APP_LISTEN_HOST).toBe("0.0.0.0");
  });

  it("splits, trims and drops empty ALLOWED_ORIGINS entries", async () => {
    const env = await loadEnv({
      ALLOWED_ORIGINS: " https://a.test , https://b.test,,",
    });
    expect(env.ALLOWED_ORIGINS).toEqual(["https://a.test", "https://b.test"]);
  });

  it("treats empty optional branding values as unset", async () => {
    const env = await loadEnv({
      SUPPORT_EMAIL: "",
      SUPPORT_PHONE: "",
      EMAIL_LOGO_URL: "",
      S3_SSE_KMS_KEY_ID: "",
    });
    expect(env.SUPPORT_EMAIL).toBeUndefined();
    expect(env.SUPPORT_PHONE).toBeUndefined();
    expect(env.EMAIL_LOGO_URL).toBeUndefined();
    expect(env.S3_SSE_KMS_KEY_ID).toBeUndefined();
  });

  it("only the literal 'false' disables the S3 deletion worker", async () => {
    expect(
      (await loadEnv({ S3_DELETION_WORKER_ENABLED: "false" }))
        .S3_DELETION_WORKER_ENABLED,
    ).toBe(false);
  });

  it("coerces numeric settings", async () => {
    const env = await loadEnv({ APP_PORT: "8080", SMTP_PORT: "587" });
    expect(env.APP_PORT).toBe(8080);
    expect(env.SMTP_PORT).toBe(587);
  });

  // Regression (fixed in this PR): SMTP_SECURE used z.coerce.boolean(), so
  // "false" (needed for STARTTLS on port 587) still parsed as true.
  it.each([
    ["false", false],
    ["0", false],
    ["true", true],
    ["1", true],
    [undefined, true],
  ])("SMTP_SECURE=%j parses as %j", async (value, expected) => {
    const env = await loadEnv({ SMTP_SECURE: value });
    expect(env.SMTP_SECURE).toBe(expected);
  });

  it.each([
    ["BETTER_AUTH_SECRET", "too-short"],
    ["ALLOWED_ORIGINS", "not-a-url"],
    ["ALLOWED_ORIGINS", " , "],
    ["DATABASE_URL", undefined],
    ["S3_DELETION_WORKER_ENABLED", "no"],
    ["SMTP_SECURE", "yes"],
    ["VAPID_SUBJECT", "http://insecure.test"],
    ["PASSPORT_ENC_KEY", "short"],
    ["PASSPORT_ENC_KEY_ID", "bad id!"],
    ["PASSPORT_ENC_PREVIOUS_KEYS", "k0:short"],
    ["PASSPORT_ENC_PREVIOUS_KEYS", "k0:a:b"],
  ])("exits with code 1 when %s=%j", async (key, value) => {
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation((code?: string | number | null) => {
        throw new Error(`exit ${code}`);
      });
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    await expect(loadEnv({ [key]: value })).rejects.toThrow("exit 1");

    expect(exit).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(expect.stringContaining(`  - ${key}`));
  });

  it("accepts a supported default language and treats empty as unset", async () => {
    expect(
      (await loadEnv({ APP_DEFAULT_LANGUAGE: "de" })).APP_DEFAULT_LANGUAGE,
    ).toBe("de");
    expect(
      (await loadEnv({ APP_DEFAULT_LANGUAGE: "" })).APP_DEFAULT_LANGUAGE,
    ).toBe("tr");
  });

  it("rejects an unsupported default language", async () => {
    vi.spyOn(process, "exit").mockImplementation((() => {
      throw new Error("exit");
    }));
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    await expect(loadEnv({ APP_DEFAULT_LANGUAGE: "fr" })).rejects.toThrow();
  });
});

describe("passport encryption key (AKK-809)", () => {
  const key = Buffer.alloc(32, 1).toString("base64");

  it("defaults the key id and treats an empty key as unset outside production", async () => {
    const env = await loadEnv({ PASSPORT_ENC_KEY: "" });
    expect(env.PASSPORT_ENC_KEY).toBeUndefined();
    expect(env.PASSPORT_ENC_KEY_ID).toBe("k1");
  });

  it("is required in production: the server refuses to start without it", async () => {
    const exit = vi
      .spyOn(process, "exit")
      .mockImplementation((code?: string | number | null) => {
        throw new Error(`exit ${code}`);
      });
    const error = vi
      .spyOn(console, "error")
      .mockImplementation(() => undefined);

    await expect(loadEnv({ NODE_ENV: "production" })).rejects.toThrow("exit 1");

    expect(exit).toHaveBeenCalledWith(1);
    expect(error).toHaveBeenCalledWith(
      expect.stringContaining("  - PASSPORT_ENC_KEY"),
    );
  });

  it("boots in production with a valid key and previous keys", async () => {
    const env = await loadEnv({
      NODE_ENV: "production",
      PASSPORT_ENC_KEY: key,
      PASSPORT_ENC_KEY_ID: "k2",
      PASSPORT_ENC_PREVIOUS_KEYS: `k1:${key}`,
    });
    expect(env.PASSPORT_ENC_KEY).toBe(key);
    expect(env.PASSPORT_ENC_KEY_ID).toBe("k2");
  });
});

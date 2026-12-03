// S3 is never reached: HeadObject goes through aws-sdk-client-mock, and a
// presigned URL is signed locally with the placeholder credentials from env.
import { HeadObjectCommand, NotFound, S3Client } from "@aws-sdk/client-s3";
import { mockClient } from "aws-sdk-client-mock";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const s3Mock = mockClient(S3Client);

const loadStorage = async (env: Record<string, string | undefined> = {}) => {
  vi.resetModules();
  for (const [name, value] of Object.entries(env)) vi.stubEnv(name, value);
  return (await import("./storage.js")).storage;
};

const signedHeaders = (url: string) =>
  new URL(url).searchParams.get("X-Amz-SignedHeaders")?.split(";") ?? [];

const MAX = 10 * 1024 * 1024;

interface Policy {
  expiration: string;
  conditions: unknown[];
}
const decodePolicy = (fields: Record<string, string>): Policy =>
  JSON.parse(Buffer.from(fields.Policy!, "base64").toString("utf8")) as Policy;

beforeEach(() => s3Mock.reset());
afterEach(() => vi.unstubAllEnvs());

describe("storage.getUploadUrl", () => {
  it("signs SSE AES256 into the URL as a header the client must send", async () => {
    const storage = await loadStorage({
      S3_SSE_ALGORITHM: undefined,
      S3_SSE_KMS_KEY_ID: undefined,
    });

    const { uploadUrl, uploadHeaders } = await storage.getUploadUrl(
      "private/students/s1/documents/passport-1.pdf",
      "application/pdf",
      MAX,
    );

    expect(signedHeaders(uploadUrl)).toContain("x-amz-server-side-encryption");
    // Signed as a header, not hoisted into the query string.
    expect(
      new URL(uploadUrl).searchParams.has("x-amz-server-side-encryption"),
    ).toBe(false);
    expect(uploadHeaders).toEqual({
      "Content-Type": "application/pdf",
      "x-amz-server-side-encryption": "AES256",
    });
  });

  it("uses aws:kms and the key id from config when set", async () => {
    const storage = await loadStorage({
      S3_SSE_ALGORITHM: "aws:kms",
      S3_SSE_KMS_KEY_ID: "test-key-id",
    });

    const { uploadUrl, uploadHeaders } = await storage.getUploadUrl(
      "private/students/s1/documents/passport-1.pdf",
      "image/png",
      MAX,
    );

    expect(signedHeaders(uploadUrl)).toEqual(
      expect.arrayContaining([
        "x-amz-server-side-encryption",
        "x-amz-server-side-encryption-aws-kms-key-id",
      ]),
    );
    expect(uploadHeaders).toEqual({
      "Content-Type": "image/png",
      "x-amz-server-side-encryption": "aws:kms",
      "x-amz-server-side-encryption-aws-kms-key-id": "test-key-id",
    });
  });

  it("ignores a KMS key id when the algorithm is AES256", async () => {
    const storage = await loadStorage({
      S3_SSE_ALGORITHM: "AES256",
      S3_SSE_KMS_KEY_ID: "test-key-id",
    });

    const { uploadUrl, uploadHeaders } = await storage.getUploadUrl(
      "k",
      "application/pdf",
      MAX,
    );

    expect(signedHeaders(uploadUrl)).not.toContain(
      "x-amz-server-side-encryption-aws-kms-key-id",
    );
    expect(uploadHeaders["x-amz-server-side-encryption"]).toBe("AES256");
    expect(uploadHeaders).not.toHaveProperty(
      "x-amz-server-side-encryption-aws-kms-key-id",
    );
  });
});

describe("storage.getUploadUrl presigned POST", () => {
  it("pins size, Content-Type, SSE and key in the signed policy", async () => {
    const storage = await loadStorage({
      S3_SSE_ALGORITHM: undefined,
      S3_SSE_KMS_KEY_ID: undefined,
    });
    const key = "private/students/s1/documents/passport-1.pdf";
    const before = Date.now();

    const { upload } = await storage.getUploadUrl(key, "application/pdf", MAX);

    expect(upload.fields).toEqual(
      expect.objectContaining({
        key,
        "Content-Type": "application/pdf",
        "x-amz-server-side-encryption": "AES256",
        "X-Amz-Algorithm": "AWS4-HMAC-SHA256",
      }),
    );
    expect(upload.fields["X-Amz-Signature"]).toMatch(/^[0-9a-f]{64}$/);

    const policy = decodePolicy(upload.fields);
    expect(policy.conditions).toEqual(
      expect.arrayContaining([
        ["content-length-range", 1, MAX],
        ["eq", "$Content-Type", "application/pdf"],
        ["eq", "$x-amz-server-side-encryption", "AES256"],
        { "x-amz-server-side-encryption": "AES256" },
        { key },
      ]),
    );
    // Expires = URL_TTL_SECONDS (300 s).
    const ttl = new Date(policy.expiration).getTime() - before;
    expect(ttl).toBeGreaterThan(290_000);
    expect(ttl).toBeLessThanOrEqual(301_000);
  });

  it("uses the caller's size limit", async () => {
    const storage = await loadStorage();

    const { upload } = await storage.getUploadUrl("k", "image/png", 1234);

    expect(decodePolicy(upload.fields).conditions).toContainEqual([
      "content-length-range",
      1,
      1234,
    ]);
  });

  it("pins the KMS key id as a field and condition when configured", async () => {
    const storage = await loadStorage({
      S3_SSE_ALGORITHM: "aws:kms",
      S3_SSE_KMS_KEY_ID: "test-key-id",
    });

    const { upload } = await storage.getUploadUrl("k", "image/png", MAX);

    expect(upload.fields).toEqual(
      expect.objectContaining({
        "x-amz-server-side-encryption": "aws:kms",
        "x-amz-server-side-encryption-aws-kms-key-id": "test-key-id",
      }),
    );
    expect(decodePolicy(upload.fields).conditions).toEqual(
      expect.arrayContaining([
        ["eq", "$x-amz-server-side-encryption", "aws:kms"],
        ["eq", "$x-amz-server-side-encryption-aws-kms-key-id", "test-key-id"],
      ]),
    );
  });
});

describe("storage.headObject", () => {
  it("returns what S3 stored", async () => {
    const storage = await loadStorage();
    s3Mock.on(HeadObjectCommand).resolves({
      ContentLength: 1234,
      ContentType: "application/pdf",
      ServerSideEncryption: "AES256",
    });

    await expect(storage.headObject("k")).resolves.toEqual({
      exists: true,
      contentLength: 1234,
      contentType: "application/pdf",
      serverSideEncryption: "AES256",
    });
    expect(s3Mock.commandCalls(HeadObjectCommand)[0]!.args[0].input).toEqual(
      expect.objectContaining({ Key: "k" }),
    );
  });

  it("maps NotFound to exists=false and keeps objectExists working", async () => {
    const storage = await loadStorage();
    s3Mock
      .on(HeadObjectCommand)
      .rejects(new NotFound({ message: "NotFound", $metadata: {} }));

    await expect(storage.headObject("k")).resolves.toEqual({ exists: false });
    await expect(storage.objectExists("k")).resolves.toBe(false);
  });

  it("rethrows other S3 errors", async () => {
    const storage = await loadStorage();
    s3Mock.on(HeadObjectCommand).rejects(new Error("AccessDenied"));

    await expect(storage.headObject("k")).rejects.toThrow("AccessDenied");
  });
});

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

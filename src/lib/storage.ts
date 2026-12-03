import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { config } from "../config/config.js";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { create } from "content-disposition";

// Credentials are passed explicitly: the host has no instance metadata service
// for the SDK's default provider chain to fall back on.
const s3Client = new S3Client({
  region: config.s3.region,
  credentials: config.s3.credentials,
});

export const URL_TTL_SECONDS = 300;

export type HeadObjectResult =
  | { exists: false }
  | {
      exists: true;
      contentLength: number | undefined;
      contentType: string | undefined;
      serverSideEncryption: string | undefined;
    };

const sseParams = () => ({
  ServerSideEncryption: config.s3.sse.algorithm,
  ...(config.s3.sse.kmsKeyId ? { SSEKMSKeyId: config.s3.sse.kmsKeyId } : {}),
});

// Must mirror sseParams(): these are the signed headers of the upload URL.
const uploadHeaders = (contentType: string): Record<string, string> => ({
  "Content-Type": contentType,
  "x-amz-server-side-encryption": config.s3.sse.algorithm,
  ...(config.s3.sse.kmsKeyId
    ? { "x-amz-server-side-encryption-aws-kms-key-id": config.s3.sse.kmsKeyId }
    : {}),
});

export const storage = {
  // Returns the presigned PUT URL and the headers the client must send with
  // it. The presigner never hoists x-amz-server-side-encryption* into the
  // query string: they are signed headers, so a PUT without them (or with a
  // different value) fails the signature check and SSE cannot be skipped.
  // Content-Type is not signed by the presigner; confirm checks it instead.
  getUploadUrl: async (key: string, contentType: string) => {
    const putCommand = new PutObjectCommand({
      Bucket: config.s3.bucket,
      Key: key,
      ContentType: contentType,
      ...sseParams(),
    });

    const uploadUrl = await getSignedUrl(s3Client, putCommand, {
      expiresIn: URL_TTL_SECONDS,
    });

    return { uploadUrl, uploadHeaders: uploadHeaders(contentType) };
  },
  getDownloadUrl: async (key: string, fileName: string) => {
    const getCommand = new GetObjectCommand({
      Bucket: config.s3.bucket,
      Key: key,
      ResponseContentDisposition: create(fileName, { type: "inline" }),
    });

    return await getSignedUrl(s3Client, getCommand, {
      expiresIn: URL_TTL_SECONDS,
    });
  },
  // What S3 really stored, as opposed to what the client declared.
  headObject: async (key: string): Promise<HeadObjectResult> => {
    try {
      const head = await s3Client.send(
        new HeadObjectCommand({ Bucket: config.s3.bucket, Key: key }),
      );
      return {
        exists: true,
        contentLength: head.ContentLength,
        contentType: head.ContentType,
        serverSideEncryption: head.ServerSideEncryption,
      };
    } catch (err) {
      if (err instanceof NotFound) return { exists: false };
      throw err;
    }
  },
  objectExists: async (key: string) => (await storage.headObject(key)).exists,
  deleteObject: async (key: string) => {
    await s3Client.send(
      new DeleteObjectCommand({ Bucket: config.s3.bucket, Key: key }),
    );
  },
};

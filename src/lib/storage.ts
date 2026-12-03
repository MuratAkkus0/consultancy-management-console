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
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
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

export interface UploadPost { url: string; fields: Record<string, string> }

export interface UploadTarget {
  // Presigned POST: S3 itself enforces size, Content-Type and SSE.
  upload: UploadPost;
  // Deprecated presigned PUT, kept while the frontend rolls over to POST so
  // backend and frontend can deploy in either order. S3 cannot cap its size;
  // confirm still verifies the stored object. Remove once no client uses it.
  uploadUrl: string;
  uploadHeaders: Record<string, string>;
}

export const storage = {
  // Returns the upload targets for a server-generated key.
  //
  // POST (preferred): the policy pins key, Content-Type, the SSE fields and
  // content-length-range [1, maxBytes], so S3 rejects an oversize, empty or
  // wrongly typed file with 400/403 before anything is stored. The client
  // sends `fields` as form fields first and the file last.
  //
  // PUT (deprecated): the presigner never hoists x-amz-server-side-encryption*
  // into the query string: they are signed headers, so a PUT without them (or
  // with a different value) fails the signature check and SSE cannot be
  // skipped. Content-Type and size are not signed; confirm checks them.
  getUploadUrl: async (
    key: string,
    contentType: string,
    maxBytes: number,
  ): Promise<UploadTarget> => {
    const putCommand = new PutObjectCommand({
      Bucket: config.s3.bucket,
      Key: key,
      ContentType: contentType,
      ...sseParams(),
    });

    const uploadUrl = await getSignedUrl(s3Client, putCommand, {
      expiresIn: URL_TTL_SECONDS,
    });

    // Every field is also added to the policy as an exact-match condition by
    // createPresignedPost; the explicit conditions below make the intent
    // visible and keep it if the field list ever changes.
    const fields = uploadHeaders(contentType);
    const upload = await createPresignedPost(s3Client, {
      Bucket: config.s3.bucket,
      Key: key,
      Fields: fields,
      Conditions: [
        ["content-length-range", 1, maxBytes],
        ["eq", "$Content-Type", contentType],
        ...Object.entries(fields)
          .filter(([name]) => name !== "Content-Type")
          .map(([name, value]): ["eq", string, string] => [
            "eq",
            `$${name}`,
            value,
          ]),
      ],
      Expires: URL_TTL_SECONDS,
    });

    return {
      upload: { url: upload.url, fields: upload.fields },
      uploadUrl,
      uploadHeaders: fields,
    };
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

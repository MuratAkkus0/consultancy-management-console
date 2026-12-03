import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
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

// Lifetime of every presigned URL and POST policy. A POST policy cannot be
// revoked, so it stays usable for this long even after confirm; keep it short
// (AKK-178 F1). Downloads re-check the stored ETag anyway.
export const URL_TTL_SECONDS = 120;

export type HeadObjectResult =
  | { exists: false }
  | {
      exists: true;
      contentLength: number | undefined;
      contentType: string | undefined;
      serverSideEncryption: string | undefined;
      etag: string | undefined;
    };

// Form fields of the presigned POST. Each one is pinned in the policy, so the
// client cannot drop or change Content-Type or the SSE settings.
const uploadFields = (contentType: string): Record<string, string> => ({
  "Content-Type": contentType,
  "x-amz-server-side-encryption": config.s3.sse.algorithm,
  ...(config.s3.sse.kmsKeyId
    ? { "x-amz-server-side-encryption-aws-kms-key-id": config.s3.sse.kmsKeyId }
    : {}),
});

export interface UploadPost {
  url: string;
  fields: Record<string, string>;
}

export interface UploadTarget {
  // Presigned POST: S3 itself enforces size, Content-Type and SSE. There is
  // deliberately no presigned PUT: a PUT URL cannot cap the size and stays
  // reusable for its whole TTL, even after confirm (AKK-138/2).
  upload: UploadPost;
}

export const storage = {
  // Returns the presigned POST for a server-generated key. The policy pins
  // key, Content-Type, the SSE fields and content-length-range [1, maxBytes],
  // so S3 rejects an oversize, empty or wrongly typed file with 400/403 before
  // anything is stored. The client sends `fields` as form fields first and the
  // file last.
  getUploadUrl: async (
    key: string,
    contentType: string,
    maxBytes: number,
  ): Promise<UploadTarget> => {
    // Every field is also added to the policy as an exact-match condition by
    // createPresignedPost; the explicit conditions below make the intent
    // visible and keep it if the field list ever changes.
    const fields = uploadFields(contentType);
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

    return { upload: { url: upload.url, fields: upload.fields } };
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
        etag: head.ETag,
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

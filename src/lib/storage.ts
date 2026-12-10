import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  S3Client,
} from "@aws-sdk/client-s3";
import { STSClient } from "@aws-sdk/client-sts";
import { config } from "../config/config.js";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { createPresignedPost } from "@aws-sdk/s3-presigned-post";
import { create } from "content-disposition";
import { createFirmCredentials } from "./firm-credentials.js";
import {
  AssumeRoleDeniedError,
  causedBy,
  isAccessDenied,
  StorageBucketNotAllowedError,
  storageUnavailable,
} from "./storage-errors.js";
import { createStorageHealth, type Failure } from "./storage-state.js";
import { createFileRevokedSinceStore } from "./storage-state-store.js";

// Credentials are passed explicitly: the host has no instance metadata service
// for the SDK's default provider chain to fall back on.
const ownClient = new S3Client({
  region: config.s3.region,
  credentials: config.s3.credentials,
});

// Firm mode (AKK-810). The broker credentials only allow sts:AssumeRole into
// the firm's role; the S3 client below signs with the temporary session
// credentials. They live in memory only and are refreshed 5 minutes before
// they expire.
const firmConfig = config.storage.firm;

export const storageHealth = createStorageHealth(
  Date.now,
  config.storage.statePath
    ? { store: createFileRevokedSinceStore(config.storage.statePath) }
    : {},
);

export const firmCredentials = firmConfig
  ? createFirmCredentials({
      sts: new STSClient({
        region: firmConfig.region,
        credentials: firmConfig.brokerCredentials,
      }),
      roleArn: firmConfig.roleArn,
      externalId: firmConfig.externalId,
    })
  : null;

const firmClient =
  firmConfig && firmCredentials
    ? new S3Client({
        region: firmConfig.region,
        credentials: () => firmCredentials.get(),
      })
    : null;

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

interface Target {
  kind: "own" | "firm";
  bucket: string;
  client: S3Client;
}

// A row's bucket decides where its object lives. null = the installation's
// own bucket (every row from before AKK-810). The row value is never client
// supplied and is checked against an allow-list of exactly the two buckets
// this installation is configured with.
const resolveTarget = (bucket?: string | null): Target => {
  if (bucket === null || bucket === undefined || bucket === config.s3.bucket) {
    return { kind: "own", bucket: config.s3.bucket, client: ownClient };
  }
  if (firmConfig && firmClient && bucket === firmConfig.bucket) {
    return { kind: "firm", bucket: firmConfig.bucket, client: firmClient };
  }
  throw new StorageBucketNotAllowedError();
};

const failureOf = (err: unknown): Failure => {
  if (causedBy(err, AssumeRoleDeniedError)) return "assume_denied";
  if (isAccessDenied(err)) return "policy_denied";
  return "transient";
};

// Runs one S3 operation against a target. Own bucket: untouched. Firm
// bucket: fails fast with 503 while revoked (no AWS call, no fallback to our
// bucket); an access refusal becomes the same generic 503; any other failure
// is recorded and rethrown unchanged.
const run = async <T>(target: Target, op: () => Promise<T>): Promise<T> => {
  if (target.kind === "own") return op();
  if (storageHealth.isRevoked()) throw storageUnavailable();
  try {
    return await op();
  } catch (err) {
    const failure = failureOf(err);
    storageHealth.operationFailed(failure);
    if (failure !== "transient") throw storageUnavailable();
    throw err;
  }
};

// Form fields of the presigned POST. Each one is pinned in the policy, so the
// client cannot drop or change Content-Type or the SSE settings. The KMS key
// belongs to our account, so a firm bucket always uses SSE-S3.
const uploadFields = (
  contentType: string,
  target: Target,
): Record<string, string> =>
  target.kind === "firm"
    ? {
        "Content-Type": contentType,
        "x-amz-server-side-encryption": "AES256",
      }
    : {
        "Content-Type": contentType,
        "x-amz-server-side-encryption": config.s3.sse.algorithm,
        ...(config.s3.sse.kmsKeyId
          ? {
              "x-amz-server-side-encryption-aws-kms-key-id":
                config.s3.sse.kmsKeyId,
            }
          : {}),
      };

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
  // Bucket for NEW documents: the firm bucket in firm mode, otherwise null
  // (= the installation's own bucket). Stored on the row at create time.
  documentsBucket: (): string | null =>
    config.storage.mode === "firm" && firmConfig ? firmConfig.bucket : null,

  // Throws the 503 when the bucket cannot be used. Lets a service refuse
  // before it writes a row.
  assertAvailable: (bucket?: string | null) => {
    const target = resolveTarget(bucket);
    if (target.kind === "firm" && storageHealth.isRevoked()) {
      throw storageUnavailable();
    }
  },

  // Client and bucket for a row's bucket, for code that streams objects
  // itself (the migration script). Same allow-list and revocation guard.
  clientFor: (bucket?: string | null) => {
    const target = resolveTarget(bucket);
    return {
      kind: target.kind,
      bucket: target.bucket,
      client: target.client,
      run: <T>(op: () => Promise<T>) => run(target, op),
    };
  },

  // Returns the presigned POST for a server-generated key. The policy pins
  // key, Content-Type, the SSE fields and content-length-range [1, maxBytes],
  // so S3 rejects an oversize, empty or wrongly typed file with 400/403 before
  // anything is stored. The client sends `fields` as form fields first and the
  // file last.
  getUploadUrl: async (
    key: string,
    contentType: string,
    maxBytes: number,
    bucket?: string | null,
  ): Promise<UploadTarget> => {
    const target = resolveTarget(bucket);
    // Every field is also added to the policy as an exact-match condition by
    // createPresignedPost; the explicit conditions below make the intent
    // visible and keep it if the field list ever changes.
    const fields = uploadFields(contentType, target);
    const upload = await run(target, () =>
      createPresignedPost(target.client, {
        Bucket: target.bucket,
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
      }),
    );

    return { upload: { url: upload.url, fields: upload.fields } };
  },
  getDownloadUrl: async (
    key: string,
    fileName: string,
    bucket?: string | null,
  ) => {
    const target = resolveTarget(bucket);
    const getCommand = new GetObjectCommand({
      Bucket: target.bucket,
      Key: key,
      ResponseContentDisposition: create(fileName, { type: "inline" }),
    });

    return run(target, () =>
      getSignedUrl(target.client, getCommand, { expiresIn: URL_TTL_SECONDS }),
    );
  },
  // What S3 really stored, as opposed to what the client declared.
  headObject: async (
    key: string,
    bucket?: string | null,
  ): Promise<HeadObjectResult> => {
    const target = resolveTarget(bucket);
    return run(target, async () => {
      try {
        const head = await target.client.send(
          new HeadObjectCommand({ Bucket: target.bucket, Key: key }),
        );
        return {
          exists: true as const,
          contentLength: head.ContentLength,
          contentType: head.ContentType,
          serverSideEncryption: head.ServerSideEncryption,
          etag: head.ETag,
        };
      } catch (err) {
        if (err instanceof NotFound) return { exists: false as const };
        throw err;
      }
    });
  },
  objectExists: async (key: string, bucket?: string | null) =>
    (await storage.headObject(key, bucket)).exists,
  deleteObject: async (key: string, bucket?: string | null) => {
    const target = resolveTarget(bucket);
    await run(target, () =>
      target.client.send(
        new DeleteObjectCommand({ Bucket: target.bucket, Key: key }),
      ),
    );
  },
};

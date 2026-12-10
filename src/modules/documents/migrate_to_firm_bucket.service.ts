// Moves documents from the installation's own bucket into the firm's bucket
// (AKK-810 A6, Aegis addendum). Pure logic over injected S3 clients and a
// store, so tests run with mocked clients and no database. The CLI is
// scripts/migrate-documents-to-firm-bucket.ts.
//
// Per object: size check, a streamed SHA-256 of the source, then a PutObject
// whose ChecksumSHA256 makes S3 itself reject different bytes, then a HeadObject
// on the copy. Only after all of that is the row's bucket switched and the old
// object queued for deletion (one transaction). Resumable and idempotent: a
// row that has a bucket is never touched, and a half-done object is simply
// copied again.
import { createHash } from "node:crypto";
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  PutObjectCommand,
  type S3Client,
} from "@aws-sdk/client-s3";
import { and, asc, eq, gt, isNull } from "drizzle-orm";
import { db } from "../../db/db.js";
import { documentsTable } from "../../db/schema/documents.js";
import { s3DeletionQueuesTable } from "../../db/schema/s3_deletion_queues.js";

export interface MigrationDocument {
  id: string;
  studentId: string;
  documentKey: string;
  sizeBytes: number;
}

export interface MigrationStore {
  // Uploaded, live documents still in the own bucket, id > afterId, by id.
  listBatch: (
    afterId: string | null,
    limit: number,
  ) => Promise<MigrationDocument[]>;
  // Switches the row to the firm bucket and queues the old object in one
  // transaction. false = the row changed or vanished meanwhile.
  commit: (doc: MigrationDocument) => Promise<boolean>;
}

export interface BucketClient {
  client: Pick<S3Client, "send">;
  bucket: string;
}

export type FailureReason =
  | "key_mismatch"
  | "source_missing"
  | "size_mismatch"
  | "checksum_mismatch"
  | "copy_failed";

export interface MigrationResult {
  apply: boolean;
  scanned: number;
  // Dry run: how many would be copied. Apply: copied and committed.
  migrated: number;
  raced: number;
  failed: Partial<Record<FailureReason, number>>;
  failedIds: string[];
}

type Body = AsyncIterable<Uint8Array>;

// Counts and ids only: file names never reach a log.
interface Log {
  info: (obj: object, msg: string) => void;
  warn: (obj: object, msg: string) => void;
}

const hashSource = async (src: BucketClient, key: string) => {
  const out = await src.client.send(
    new GetObjectCommand({ Bucket: src.bucket, Key: key }),
  );
  if (!out.Body) throw new Error("empty body");
  const hash = createHash("sha256");
  let size = 0;
  for await (const chunk of out.Body as unknown as Body) {
    hash.update(chunk);
    size += chunk.byteLength;
  }
  return { sha256: hash.digest("base64"), size };
};

class Failure extends Error {
  constructor(readonly reason: FailureReason) {
    super(reason);
  }
}

const copyObject = async (
  doc: MigrationDocument,
  own: BucketClient,
  firm: BucketClient,
) => {
  const key = doc.documentKey;
  let head;
  try {
    head = await own.client.send(
      new HeadObjectCommand({ Bucket: own.bucket, Key: key }),
    );
  } catch (err) {
    if (err instanceof Error && err.name === "NotFound") {
      throw new Failure("source_missing");
    }
    throw err;
  }
  if (head.ContentLength !== doc.sizeBytes) throw new Failure("size_mismatch");

  const { sha256, size } = await hashSource(own, key);
  if (size !== doc.sizeBytes) throw new Failure("size_mismatch");

  // Second read: S3 compares the received bytes with ChecksumSHA256 and
  // refuses the object when the source changed between the two reads.
  const source = await own.client.send(
    new GetObjectCommand({ Bucket: own.bucket, Key: key }),
  );
  await firm.client.send(
    new PutObjectCommand({
      Bucket: firm.bucket,
      Key: key,
      Body: source.Body as never,
      ContentLength: size,
      ContentType: head.ContentType,
      ServerSideEncryption: "AES256",
      ChecksumSHA256: sha256,
    }),
  );

  const copy = await firm.client.send(
    new HeadObjectCommand({
      Bucket: firm.bucket,
      Key: key,
      ChecksumMode: "ENABLED",
    }),
  );
  if (copy.ContentLength !== size || copy.ChecksumSHA256 !== sha256) {
    throw new Failure("checksum_mismatch");
  }
};

const dropFirmCopy = async (firm: BucketClient, key: string) => {
  try {
    await firm.client.send(
      new DeleteObjectCommand({ Bucket: firm.bucket, Key: key }),
    );
  } catch {
    // Best effort: an orphan copy in the firm's own bucket is harmless and
    // is overwritten by the next run.
  }
};

export const migrateDocuments = async ({
  store,
  own,
  firm,
  apply = false,
  batchSize = 50,
  limit = Infinity,
  signal,
  log,
}: {
  store: MigrationStore;
  own: BucketClient;
  firm: BucketClient;
  apply?: boolean;
  batchSize?: number | undefined;
  limit?: number | undefined;
  signal?: AbortSignal | undefined;
  log?: Log | undefined;
}): Promise<MigrationResult> => {
  const result: MigrationResult = {
    apply,
    scanned: 0,
    migrated: 0,
    raced: 0,
    failed: {},
    failedIds: [],
  };
  const fail = (id: string, reason: FailureReason) => {
    result.failed[reason] = (result.failed[reason] ?? 0) + 1;
    result.failedIds.push(id);
    log?.warn({ documentId: id, reason }, "document not migrated");
  };

  let afterId: string | null = null;
  while (!signal?.aborted && result.scanned < limit) {
    const docs = await store.listBatch(
      afterId,
      Math.min(batchSize, limit - result.scanned),
    );
    if (docs.length === 0) break;

    for (const doc of docs) {
      if (signal?.aborted) break;
      afterId = doc.id;
      result.scanned += 1;

      if (!doc.documentKey.startsWith(`private/students/${doc.studentId}/`)) {
        fail(doc.id, "key_mismatch");
        continue;
      }
      if (!apply) {
        // Dry run changes nothing: no reads, no writes.
        result.migrated += 1;
        continue;
      }

      try {
        await copyObject(doc, own, firm);
      } catch (err) {
        await dropFirmCopy(firm, doc.documentKey);
        fail(doc.id, err instanceof Failure ? err.reason : "copy_failed");
        continue;
      }

      if (await store.commit(doc)) {
        result.migrated += 1;
      } else {
        await dropFirmCopy(firm, doc.documentKey);
        result.raced += 1;
      }
    }
  }

  log?.info(
    {
      apply,
      scanned: result.scanned,
      migrated: result.migrated,
      raced: result.raced,
      failed: result.failed,
    },
    apply ? "document migration finished" : "document migration dry run",
  );
  return result;
};

export const createDbMigrationStore = (
  ownBucketName: string,
  firmBucketName: string,
): MigrationStore => ({
  listBatch: (afterId, limit) =>
    db
      .select({
        id: documentsTable.id,
        studentId: documentsTable.studentId,
        documentKey: documentsTable.documentKey,
        sizeBytes: documentsTable.sizeBytes,
      })
      .from(documentsTable)
      .where(
        and(
          eq(documentsTable.status, "uploaded"),
          isNull(documentsTable.deletedAt),
          isNull(documentsTable.bucket),
          afterId ? gt(documentsTable.id, afterId) : undefined,
        ),
      )
      .orderBy(asc(documentsTable.id))
      .limit(limit),

  commit: (doc) =>
    db.transaction(async (tx) => {
      const updated = await tx
        .update(documentsTable)
        .set({ bucket: firmBucketName })
        .where(
          and(
            eq(documentsTable.id, doc.id),
            isNull(documentsTable.bucket),
            isNull(documentsTable.deletedAt),
          ),
        )
        .returning({ id: documentsTable.id });
      if (updated.length === 0) return false;

      // The old object goes to the deletion queue only now, after the copy
      // is verified and the row points at it.
      await tx
        .insert(s3DeletionQueuesTable)
        .values({ objectKey: doc.documentKey, bucket: ownBucketName })
        .onConflictDoNothing({ target: [s3DeletionQueuesTable.objectKey, s3DeletionQueuesTable.bucket] });
      return true;
    }),
});

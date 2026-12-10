// Shared server-side checks for the two-step direct-to-S3 upload flow
// (documents and invoices). The stored object is the only fact; the client's
// declaration is checked against it, never trusted on its own.
import { sql } from "drizzle-orm";
import { db, s3DeletionQueuesTable } from "../db/index.js";
import { logger } from "./logger.js";
import { storage, URL_TTL_SECONDS, type HeadObjectResult } from "./storage.js";

const log = logger.child({ module: "upload-verification" });

export type StoredObject = Extract<HeadObjectResult, { exists: true }>;

// Clock-skew allowance on top of the POST policy lifetime.
export const UPLOAD_WINDOW_MARGIN_SECONDS = 60;

// "image/PNG; foo=bar" -> "image/png". S3 stores the Content-Type the client
// sent; only the media type itself has to match the declaration.
const mediaType = (value: string | undefined) =>
  value?.split(";")[0]?.trim().toLowerCase();

// Defence in depth behind the presigned POST policy: anything above the
// limit, or not exactly what was declared, or stored without server-side
// encryption, is rejected.
export const matchesDeclaration = (
  head: StoredObject,
  declared: { sizeBytes: number; mimeType: string },
  maxBytes: number,
) =>
  head.contentLength !== undefined &&
  head.contentLength <= maxBytes &&
  head.contentLength === declared.sizeBytes &&
  mediaType(head.contentType) === mediaType(declared.mimeType) &&
  Boolean(head.serverSideEncryption);

// Drop a rejected upload. The object is deleted right away, and the key is
// also queued for the deletion worker once the POST policy has surely expired:
// until then whoever holds the form fields can POST to the same key again,
// which would otherwise leave an orphan under a row that is already gone
// (AKK-178 F1/F3). The delayed queue row also covers a failed immediate delete.
export const discardRejectedUpload = async (
  objectKey: string,
  bucket?: string | null,
) => {
  try {
    await storage.deleteObject(objectKey, bucket);
  } catch (err) {
    log.warn(
      { objectKey, err },
      "rejected upload: s3 delete failed, the queued retry will remove it",
    );
  }

  const notBefore = new Date(
    Date.now() + (URL_TTL_SECONDS + UPLOAD_WINDOW_MARGIN_SECONDS) * 1000,
  );
  try {
    await db
      .insert(s3DeletionQueuesTable)
      .values({ objectKey, bucket: bucket ?? null, nextAttemptAt: notBefore })
      .onConflictDoUpdate({
        target: [s3DeletionQueuesTable.objectKey, s3DeletionQueuesTable.bucket],
        set: {
          nextAttemptAt: sql`greatest(${s3DeletionQueuesTable.nextAttemptAt}, excluded.next_attempt_at)`,
        },
      });
  } catch (err) {
    // The row is already gone or soft-deleted, so the object is unreachable;
    // this only leaves an orphan for manual cleanup.
    log.error(
      { objectKey, err },
      "rejected upload: could not queue s3 deletion",
    );
  }
};

export type ConfirmedObjectCheck =
  "unchanged" | "changed" | "missing" | "unverifiable";

// Is the object under `objectKey` still the one confirm verified? A presigned
// POST stays valid for its whole TTL, so a holder of the form fields could
// replace the bytes after confirm (AKK-178 F1). Rows confirmed before the
// ETag was recorded are "unverifiable": their upload windows closed long ago,
// so nobody could have written to their keys since.
export const checkConfirmedObject = async (
  objectKey: string,
  storedEtag: string | null,
  bucket?: string | null,
): Promise<ConfirmedObjectCheck> => {
  if (!storedEtag) {
    return "unverifiable";
  }
  const head = await storage.headObject(objectKey, bucket);
  if (!head.exists) {
    return "missing";
  }
  return head.etag === storedEtag ? "unchanged" : "changed";
};

export const STORED_FILE_CHANGED_MESSAGE =
  "The stored file no longer matches the confirmed upload. Please upload it again.";

// Confirm lost a race against the pending-upload cleanup (AKK-170): the row
// was removed and its key queued for deletion between confirm's read and its
// update. The client has to start a new upload (409 in both services).
export const UPLOAD_EXPIRED_MESSAGE =
  "This upload has expired. Please start a new upload.";

import createHttpError from "http-errors";

// Body sent while the firm's bucket cannot be reached. Deliberately generic:
// no role ARN, bucket name or account id (AKK-810, Aegis A4).
export const STORAGE_UNAVAILABLE_MESSAGE =
  "Document storage is temporarily unavailable. Please try again later.";
export const STORAGE_UNAVAILABLE_CODE = "STORAGE_UNAVAILABLE";

export const storageUnavailable = () =>
  createHttpError(503, STORAGE_UNAVAILABLE_MESSAGE, {
    expose: true,
    code: STORAGE_UNAVAILABLE_CODE,
  });

// STS refused the AssumeRole: the role is gone, its trust policy changed or
// the ExternalId no longer matches. The message never carries the cause text.
export class AssumeRoleDeniedError extends Error {
  constructor() {
    super("AssumeRole denied");
    this.name = "AssumeRoleDeniedError";
  }
}

// STS failed for another reason (network, throttling, 5xx).
export class AssumeRoleFailedError extends Error {
  constructor(options?: { cause?: unknown }) {
    super("AssumeRole failed", options);
    this.name = "AssumeRoleFailedError";
  }
}

// A row names a bucket that is neither the installation's own bucket nor the
// configured firm bucket. Row buckets are never client-supplied; this only
// fires on corrupted data or tampering.
export class StorageBucketNotAllowedError extends Error {
  constructor() {
    super("Bucket is not on the storage allow-list");
    this.name = "StorageBucketNotAllowedError";
  }
}

export const isAccessDenied = (err: unknown): boolean => {
  if (!(err instanceof Error)) return false;
  const status = (err as { $metadata?: { httpStatusCode?: number } }).$metadata
    ?.httpStatusCode;
  return (
    err.name === "AccessDenied" ||
    err.name === "AccessDeniedException" ||
    err.name === "Forbidden" ||
    status === 403
  );
};

export const causedBy = <T extends Error>(
  err: unknown,
  type: new (...args: never[]) => T,
): err is T => {
  for (let e: unknown = err, depth = 0; e && depth < 4; depth++) {
    if (e instanceof type) return true;
    e = (e as { cause?: unknown }).cause;
  }
  return false;
};

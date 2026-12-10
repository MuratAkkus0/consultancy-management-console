import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
} from "@aws-sdk/client-s3";
import { randomUUID } from "node:crypto";
import { config } from "../config/config.js";
import { createIntervalWorker } from "./interval-worker.js";
import { logger } from "./logger.js";
import { firmCredentials, storage, storageHealth } from "./storage.js";
import {
  AssumeRoleDeniedError,
  causedBy,
  isAccessDenied,
} from "./storage-errors.js";
import type { Failure } from "./storage-state.js";

const log = logger.child({ module: "storage-probe" });

// Boot self-check and the 5-minute re-probe: a fresh AssumeRole, then put,
// get and delete of a synthetic object under private/_probe/. Updates the
// storage state; never throws. Logs reason codes only: no ARN, bucket,
// account id or SDK message.
export const probeFirmStorage = async (): Promise<void> => {
  const firm = config.storage.firm;
  if (!firm || !firmCredentials) return;

  const key = `private/_probe/${randomUUID()}`;
  try {
    await firmCredentials.get({ force: true });
    const { client, bucket } = storage.clientFor(firm.bucket);
    await client.send(
      new PutObjectCommand({
        Bucket: bucket,
        Key: key,
        Body: "probe",
        ContentType: "text/plain",
        ServerSideEncryption: "AES256",
      }),
    );
    await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }));
    await client.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }));
    const before = storageHealth.state();
    storageHealth.probeSucceeded();
    if (before !== "ok") log.info({ from: before }, "firm storage recovered");
  } catch (err) {
    const failure: Failure = causedBy(err, AssumeRoleDeniedError)
      ? "assume_denied"
      : isAccessDenied(err)
        ? "policy_denied"
        : "transient";
    storageHealth.probeFailed(failure);
    const status = storageHealth.status();
    log.warn(
      { failure, state: status.state },
      "firm storage probe failed",
    );
  }

  if (storageHealth.revokedTooLong()) {
    log.error(
      { state: "revoked" },
      "firm storage has been revoked for more than 7 days; queued deletions are blocked",
    );
  }
};

const worker = createIntervalWorker({
  name: "firm storage probe",
  log,
  run: () => probeFirmStorage(),
});

export const startStorageProbe = ({
  intervalMs = config.storage.probeIntervalMs,
}: { intervalMs?: number } = {}) => worker.start({ intervalMs });
export const stopStorageProbe = worker.stop;

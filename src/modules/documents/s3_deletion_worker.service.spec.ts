import { afterEach, describe, expect, it, vi } from "vitest";

interface Row {
  id: string;
  objectKey: string;
  attempts: number;
  lastError: string | null;
  nextAttemptAt: Date;
}

const row = (id: string, attempts = 0): Row => ({
  id,
  objectKey: `private/students/${id}/documents/passport-${id}.pdf`,
  attempts,
  lastError: null,
  nextAttemptAt: new Date(0),
});

// A minimal stand-in for the drizzle query builder. By default the first claim
// returns `rows` and later claims return nothing (claimed rows get a lease);
// pass `claim` to control every claim (argument: 0-based claim number).
const loadWorker = async (
  rows: Row[],
  claim: (n: number) => Row[] = (n) => (n === 0 ? rows : []),
) => {
  vi.resetModules();

  const log = { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() };
  vi.doMock("../../lib/logger.js", () => ({ logger: { child: () => log } }));

  const deleteObject = vi.fn<(key: string) => Promise<void>>();
  vi.doMock("../../lib/storage.js", () => ({ storage: { deleteObject } }));

  let claims = 0;
  const select = () => ({
    from: () => ({
      where: () => ({
        orderBy: () => ({
          limit: () => ({
            for: () => Promise.resolve(claim(claims++)),
          }),
        }),
      }),
    }),
  });

  const updates: Record<string, unknown>[] = [];
  const update = () => ({
    set: (values: Record<string, unknown>) => ({
      where: () => {
        updates.push(values);
        return Promise.resolve();
      },
    }),
  });
  const deleteWhere = vi.fn<() => Promise<void>>(() => Promise.resolve());

  vi.doMock("../../db/db.js", () => ({
    db: {
      transaction: (fn: (tx: unknown) => unknown) => fn({ select, update }),
      update,
      delete: () => ({ where: deleteWhere }),
    },
  }));

  const worker = await import("./s3_deletion_worker.service.js");
  return {
    worker,
    log,
    deleteObject,
    deleteWhere,
    updates,
    claimCount: () => claims,
  };
};

describe("processS3DeletionQueue", () => {
  afterEach(() => {
    vi.doUnmock("../../lib/logger.js");
    vi.doUnmock("../../lib/storage.js");
    vi.doUnmock("../../db/db.js");
  });

  it("deletes every claimed object and its queue row", async () => {
    const { worker, log, deleteObject, deleteWhere } = await loadWorker([
      row("a"),
      row("b"),
    ]);
    deleteObject.mockResolvedValue(undefined);

    await expect(worker.processS3DeletionQueue()).resolves.toBe(2);

    expect(deleteObject).toHaveBeenCalledTimes(2);
    expect(deleteWhere).toHaveBeenCalledTimes(2);
    expect(log.info).toHaveBeenCalledWith(
      { processed: 2 },
      "s3 deletion queue processed",
    );
    expect(log.warn).not.toHaveBeenCalled();
  });

  it("logs an empty run at debug only", async () => {
    const { worker, log } = await loadWorker([]);

    await expect(worker.processS3DeletionQueue()).resolves.toBe(0);

    expect(log.info).not.toHaveBeenCalled();
    expect(log.debug).toHaveBeenCalledWith(
      { processed: 0 },
      "s3 deletion queue processed",
    );
  });

  it("reschedules a failed deletion with backoff and logs a warning", async () => {
    const { worker, log, deleteObject, deleteWhere, updates } =
      await loadWorker([row("a", 1)]);
    const err = new Error("AccessDenied");
    deleteObject.mockRejectedValue(err);

    const before = Date.now();
    await expect(worker.processS3DeletionQueue()).resolves.toBe(0);

    expect(deleteWhere).not.toHaveBeenCalled();
    // updates[0] is the claim lease, updates[1] the failure.
    const failure = updates[1]!;
    expect(failure.attempts).toBe(2);
    expect(failure.lastError).toBe("Error: AccessDenied");
    // backoff for attempt 2 = 60s * 2^2
    expect((failure.nextAttemptAt as Date).getTime()).toBeGreaterThanOrEqual(
      before + 4 * 60_000,
    );

    expect(log.warn).toHaveBeenCalledWith(
      {
        stage: "s3_delete",
        objectKey: "private/students/a/documents/passport-a.pdf",
        attempts: 2,
        err,
      },
      "s3 object deletion failed",
    );
    expect(log.error).not.toHaveBeenCalled();
  });

  it("emits a dead-letter error when a row reaches MAX_ATTEMPTS", async () => {
    const { worker, log, deleteObject } = await loadWorker([row("a", 4)]);
    deleteObject.mockRejectedValue(new Error("AccessDenied"));

    await worker.processS3DeletionQueue();

    expect(worker.MAX_ATTEMPTS).toBe(5);
    expect(log.error).toHaveBeenCalledWith(
      {
        id: "a",
        objectKey: "private/students/a/documents/passport-a.pdf",
        attempts: 5,
      },
      "s3 object deletion gave up; row left as dead letter",
    );
  });

  it("logs a row delete failure as stage row_delete without counting an attempt", async () => {
    const { worker, log, deleteObject, deleteWhere, updates } =
      await loadWorker([row("a", 1)]);
    deleteObject.mockResolvedValue(undefined);
    const err = new Error("connection terminated");
    deleteWhere.mockRejectedValueOnce(err);

    await expect(worker.processS3DeletionQueue()).resolves.toBe(0);

    expect(deleteObject).toHaveBeenCalledTimes(1);
    // Only the claim lease was written: no attempts/lastError/backoff update.
    expect(updates).toHaveLength(1);
    expect(updates[0]).not.toHaveProperty("attempts");
    expect(log.warn).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      { stage: "row_delete", id: "a", attempts: 1, err },
      "s3 deletion queue row delete failed",
    );
    expect(log.warn).not.toHaveBeenCalledWith(
      expect.anything(),
      "s3 object deletion failed",
    );
    expect(log.error).not.toHaveBeenCalled();
  });

  it("keeps going with the rest of the batch after a row delete failure", async () => {
    const { worker, deleteObject, deleteWhere } = await loadWorker([
      row("a"),
      row("b"),
    ]);
    deleteObject.mockResolvedValue(undefined);
    deleteWhere.mockRejectedValueOnce(new Error("deadlock"));

    await expect(worker.processS3DeletionQueue()).resolves.toBe(1);
    expect(deleteWhere).toHaveBeenCalledTimes(2);
  });

  it("finishes the current batch and claims no further batch once aborted", async () => {
    const BATCH = 50;
    const fullBatch = (n: number) =>
      Array.from({ length: BATCH }, (_, i) => row(`${n}-${i}`));
    // A backlog that never runs dry.
    const { worker, deleteObject, deleteWhere, claimCount } = await loadWorker(
      [],
      fullBatch,
    );
    const controller = new AbortController();
    deleteObject.mockImplementation(() => {
      // Shutdown arrives in the middle of the first batch.
      if (deleteObject.mock.calls.length === 10) controller.abort();
      return Promise.resolve();
    });

    await expect(
      worker.processS3DeletionQueue(controller.signal),
    ).resolves.toBe(BATCH);

    expect(claimCount()).toBe(1);
    expect(deleteObject).toHaveBeenCalledTimes(BATCH);
    expect(deleteWhere).toHaveBeenCalledTimes(BATCH);
  });

  it("claims nothing when the signal is already aborted", async () => {
    const { worker, deleteObject, claimCount } = await loadWorker([row("a")]);
    const controller = new AbortController();
    controller.abort();

    await expect(
      worker.processS3DeletionQueue(controller.signal),
    ).resolves.toBe(0);
    expect(claimCount()).toBe(0);
    expect(deleteObject).not.toHaveBeenCalled();
  });
});

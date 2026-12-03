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

// A minimal stand-in for the drizzle query builder: the first claim returns
// `rows`, later claims return nothing (claimed rows get a lease).
const loadWorker = async (rows: Row[]) => {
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
            for: () => Promise.resolve(claims++ === 0 ? rows : []),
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
  const deleteWhere = vi.fn(() => Promise.resolve());

  vi.doMock("../../db/db.js", () => ({
    db: {
      transaction: (fn: (tx: unknown) => unknown) => fn({ select, update }),
      update,
      delete: () => ({ where: deleteWhere }),
    },
  }));

  const worker = await import("./s3_deletion_worker.service.js");
  return { worker, log, deleteObject, deleteWhere, updates };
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
});

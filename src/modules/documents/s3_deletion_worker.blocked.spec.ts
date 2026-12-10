// AKK-810 A4: while the firm's access is revoked, queued deletions are kept,
// retried with a long backoff and never counted towards the dead-letter cap.
import createHttpError from "http-errors";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
const log = vi.hoisted(() => ({
  info: vi.fn(),
  debug: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
}));
vi.mock("../../lib/logger.js", () => ({ logger: { child: () => log } }));
const deleteObject = vi.hoisted(() => vi.fn());
vi.mock("../../lib/storage.js", () => ({ storage: { deleteObject } }));

import { fakeDb } from "../../test/fake-db.js";
import { processS3DeletionQueue } from "./s3_deletion_worker.service.js";

const CLAIM = /^select .* from "s3_deletion_queues"/i;
const row = (over: Record<string, unknown> = {}) => ({
  id: "q1",
  objectKey: "private/students/s1/documents/a.pdf",
  bucket: "firm-bucket",
  attempts: 4,
  lastError: null,
  blockedReason: null,
  nextAttemptAt: new Date(0),
  ...over,
});
const unavailable = () =>
  createHttpError(503, "unavailable", { expose: true, code: "STORAGE_UNAVAILABLE" });

describe("processS3DeletionQueue while storage is revoked", () => {
  beforeEach(() => {
    fakeDb.reset();
    vi.clearAllMocks();
  });

  it("passes the row's bucket to the delete", async () => {
    fakeDb.once(CLAIM, [row()]);
    deleteObject.mockResolvedValue(undefined);

    await processS3DeletionQueue();

    expect(deleteObject).toHaveBeenCalledWith(
      "private/students/s1/documents/a.pdf",
      "firm-bucket",
    );
  });

  it("keeps the row, does not count the attempt and backs off for a long time", async () => {
    fakeDb.once(CLAIM, [row()]);
    deleteObject.mockRejectedValue(unavailable());
    const before = Date.now();

    await expect(processS3DeletionQueue()).resolves.toBe(0);

    const updates = fakeDb.writes.filter((w) => w.sql.startsWith("update \"s3_deletion_queues\""));
    const blocked = updates.find((u) => u.sql.includes('"blocked_reason"'))!;
    expect(blocked.sql).not.toMatch(/"attempts"/);
    expect(blocked.params).toContain("storage_unavailable");
    const next = blocked.params.find(
      (p) => typeof p === "string" && /^\d{4}-/.test(p) && Date.parse(p) > before + 25 * 60_000,
    );
    expect(next).toBeDefined();
    expect(fakeDb.writes.some((w) => w.sql.startsWith("delete from \"s3_deletion_queues\""))).toBe(false);
    expect(log.error).not.toHaveBeenCalled();
    expect(log.warn).toHaveBeenCalledWith(
      { blocked: 1 },
      "storage revoked: queued s3 deletions kept for a later retry",
    );
  });

  it("a row at 4 attempts does not dead-letter while blocked", async () => {
    fakeDb.once(CLAIM, [row({ attempts: 4 })]);
    deleteObject.mockRejectedValue(unavailable());

    await processS3DeletionQueue();

    expect(log.error).not.toHaveBeenCalled();
  });

  it("an ordinary failure still counts and clears a block", async () => {
    fakeDb.once(CLAIM, [row({ attempts: 0, blockedReason: "storage_unavailable" })]);
    deleteObject.mockRejectedValue(new Error("timeout"));

    await processS3DeletionQueue();

    const failure = fakeDb.writes.find((w) => w.sql.includes('"attempts" = '))!;
    expect(failure.sql).toMatch(/"blocked_reason" = \$\d/);
    expect(failure.params).toContain(1);
    expect(failure.params).toContain(null);
  });

  it("drains the row once storage is back", async () => {
    fakeDb.once(CLAIM, [row({ blockedReason: "storage_unavailable" })]);
    deleteObject.mockResolvedValue(undefined);

    await expect(processS3DeletionQueue()).resolves.toBe(1);

    expect(fakeDb.writes.some((w) => w.sql.startsWith("delete from \"s3_deletion_queues\""))).toBe(true);
  });
});

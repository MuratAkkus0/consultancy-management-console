import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { describe, expect, it, vi } from "vitest";
import { s3DeletionQueuesTable } from "../../db/schema/s3_deletion_queues.js";
import {
  countS3DeletionDeadLetters,
  EXIT_CHECK_FAILED,
  EXIT_DEAD_LETTERS,
  EXIT_OK,
  runS3DeletionDeadLetterCheck,
} from "./s3_deletion_deadletter_check.js";
import { MAX_ATTEMPTS } from "./s3_deletion_queue.constants.js";

const makeLog = () => ({ info: vi.fn(), error: vi.fn() });

// Everything the check wrote to the log, as one string, to assert on leaks.
const logged = (log: ReturnType<typeof makeLog>) =>
  JSON.stringify([...log.info.mock.calls, ...log.error.mock.calls]);

describe("runS3DeletionDeadLetterCheck", () => {
  it("exits 0 and logs at info when there are no dead letters", async () => {
    const log = makeLog();

    await expect(
      runS3DeletionDeadLetterCheck({ count: () => Promise.resolve(0), log }),
    ).resolves.toBe(EXIT_OK);

    expect(log.error).not.toHaveBeenCalled();
    expect(log.info).toHaveBeenCalledWith(
      { deadLetters: 0 },
      expect.any(String),
    );
  });

  it("exits non-zero and logs the count at error when dead letters exist", async () => {
    const log = makeLog();

    await expect(
      runS3DeletionDeadLetterCheck({ count: () => Promise.resolve(7), log }),
    ).resolves.toBe(EXIT_DEAD_LETTERS);

    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledWith(
      { deadLetters: 7, maxAttempts: MAX_ATTEMPTS },
      expect.stringContaining("docs/runbooks/s3-deletion-queue.md"),
    );
  });

  it("logs only the error class when the query fails, never its message", async () => {
    const log = makeLog();
    const leaky = new Error(
      'duplicate key: object_key "private/students/0f3c/documents/passport.pdf"',
    );

    await expect(
      runS3DeletionDeadLetterCheck({ count: () => Promise.reject(leaky), log }),
    ).resolves.toBe(EXIT_CHECK_FAILED);

    expect(log.error).toHaveBeenCalledWith(
      { reason: "Error" },
      expect.any(String),
    );
    expect(logged(log)).not.toContain("private/students");
  });

  it("uses exit codes systemd reports as failures and that differ from a Node crash", () => {
    expect(EXIT_OK).toBe(0);
    expect(new Set([EXIT_DEAD_LETTERS, EXIT_CHECK_FAILED, 1]).size).toBe(3);
    expect(EXIT_DEAD_LETTERS).toBeGreaterThan(0);
    expect(EXIT_CHECK_FAILED).toBeGreaterThan(0);
  });
});

describe("countS3DeletionDeadLetters", () => {
  it("counts s3_deletion_queues rows with attempts >= MAX_ATTEMPTS", async () => {
    const $count = vi.fn((_table: unknown, _where?: SQL) =>
      Promise.resolve(4),
    );

    await expect(
      countS3DeletionDeadLetters({
        $count,
      } as unknown as Parameters<typeof countS3DeletionDeadLetters>[0]),
    ).resolves.toBe(4);

    expect($count).toHaveBeenCalledTimes(1);
    const [table, where] = $count.mock.calls[0]!;
    expect(table).toBe(s3DeletionQueuesTable);

    const query = new PgDialect().sqlToQuery(where!);
    expect(query.sql).toBe('"s3_deletion_queues"."attempts" >= $1');
    expect(query.params).toEqual([MAX_ATTEMPTS]);
  });

  it("matches the worker's dead-letter threshold", async () => {
    const worker = await import("./s3_deletion_worker.service.js");
    expect(worker.MAX_ATTEMPTS).toBe(MAX_ATTEMPTS);
  });
});

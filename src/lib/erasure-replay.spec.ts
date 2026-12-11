// Post-restore erasure replay (AKK-542, fix-plan §2 F7 tests 1 and 4 at unit
// level). The DB is the SQL-recording fake; anonymizeUserInTx is mocked here
// (its SQL is covered in service-helpers.spec.ts, the full round trip in
// erasure-replay.db.spec.ts).
import { beforeEach, describe, expect, it, vi } from "vitest";
vi.mock("../db/db.js", async () =>
  (await import("../test/fake-db.js")).fakeDbModule(),
);
const helpers = vi.hoisted(() => ({
  anonymizeUserInTx: vi.fn(
    (_tx: unknown, _id: string, _role: string): Promise<unknown> =>
      Promise.resolve({ user: {}, queuedKeys: 0 }),
  ),
  purgeStudentDocumentsInTx: vi.fn(
    (_tx: unknown, _id: string): Promise<unknown> =>
      Promise.resolve({ queuedKeys: 0 }),
  ),
}));
vi.mock("./service-helpers.js", () => helpers);

import { fakeDb } from "../test/fake-db.js";
import type { ErasureEntry } from "./erasure-ledger.js";

const { LedgerCorruptError } = await import("./erasure-ledger.js");
const { replayErasures, runErasureReplay, waitFor } =
  await import("./erasure-replay.js");

const A = "0b5c4a0e-6f2c-4c3e-9a51-3f1f1b2a7c01";
const B = "7d0c9e3a-1b2c-4d5e-8f60-718293a4b5c6";
const C = "9a8b7c6d-5e4f-4a3b-8c2d-1e0f9a8b7c6d";
const D = "1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d";
const entry = (userId: string, role = "student"): ErasureEntry =>
  ({
    v: 1,
    ts: "2026-12-06T10:00:00.000Z",
    userId,
    role,
    action: "anonymize",
  }) as ErasureEntry;

// userId -> what users.findFirst returns
const usersById = (rows: Record<string, unknown>) =>
  fakeDb.on(
    /from "users"/,
    (q: { params: unknown[] }) =>
      rows[String(q.params.find((p) => typeof p === "string" && p in rows))],
  );

beforeEach(() => {
  fakeDb.reset();
  helpers.anonymizeUserInTx.mockReset();
  helpers.anonymizeUserInTx.mockResolvedValue({ user: {}, queuedKeys: 0 });
  helpers.purgeStudentDocumentsInTx.mockReset();
  helpers.purgeStudentDocumentsInTx.mockResolvedValue({ queuedKeys: 0 });
});

describe("replayErasures: document purges (AKK-813)", () => {
  const purge = (userId: string): ErasureEntry => ({
    ...entry(userId),
    action: "purge_documents",
  });

  it("re-applies a document-only purge without erasing the account", async () => {
    usersById({ [A]: { role: "student", status: "active" } });
    helpers.purgeStudentDocumentsInTx.mockResolvedValue({ queuedKeys: 2 });

    const result = await replayErasures([purge(A)], { apply: true });

    expect(result).toMatchObject({
      documentPurgesApplied: 1,
      applied: 0,
      s3KeysQueued: 2,
    });
    expect(helpers.anonymizeUserInTx).not.toHaveBeenCalled();
    expect(helpers.purgeStudentDocumentsInTx.mock.calls[0]![1]).toBe(A);
  });

  it("a dry run only counts it", async () => {
    usersById({ [A]: { role: "student", status: "active" } });
    const result = await replayErasures([purge(A)], { apply: false });
    expect(result).toMatchObject({ documentPurgesPending: 1, pending: 0 });
    expect(helpers.purgeStudentDocumentsInTx).not.toHaveBeenCalled();
  });

  it("a full erasure for the same user wins over a document purge", async () => {
    usersById({ [A]: { role: "student", status: "active" } });
    const result = await replayErasures([purge(A), entry(A)], { apply: true });
    expect(result).toMatchObject({ applied: 1, documentPurgesApplied: 0 });
    expect(helpers.purgeStudentDocumentsInTx).not.toHaveBeenCalled();
  });

  it("an erased or unknown user is skipped", async () => {
    usersById({ [A]: { role: "student", status: "deleted" } });
    const result = await replayErasures([purge(A), purge(D)], { apply: true });
    expect(result).toMatchObject({ alreadyErased: 1, notFound: 1 });
  });
});

describe("replayErasures", () => {
  it("erases live users, skips erased and unknown ones, and counts queued S3 keys", async () => {
    usersById({
      [A]: { role: "student", status: "active" },
      [B]: { role: "consultant", status: "soft_deleted" },
      [C]: { role: "student", status: "deleted" },
    });
    helpers.anonymizeUserInTx.mockImplementation((_tx, id) =>
      Promise.resolve({ user: {}, queuedKeys: id === A ? 3 : 1 }),
    );

    const result = await replayErasures(
      [entry(A), entry(B, "consultant"), entry(C), entry(D)],
      { apply: true },
    );

    expect(result).toEqual({
      entries: 4,
      users: 4,
      applied: 2,
      pending: 0,
      alreadyErased: 1,
      notFound: 1,
      documentPurgesApplied: 0,
      documentPurgesPending: 0,
      s3KeysQueued: 4,
    });
    expect(
      helpers.anonymizeUserInTx.mock.calls.map(([, id, role]) => [id, role]),
    ).toEqual([
      [A, "student"],
      [B, "consultant"],
    ]);
    // No ID in the result: counts only.
    expect(JSON.stringify(result)).not.toMatch(/[0-9a-f]{8}-/);
  });

  it("is idempotent: a second run over the same state erases nothing", async () => {
    usersById({ [A]: { role: "student", status: "deleted" } });

    const result = await replayErasures([entry(A)], { apply: true });

    expect(result).toMatchObject({ applied: 0, alreadyErased: 1 });
    expect(helpers.anonymizeUserInTx).not.toHaveBeenCalled();
  });

  it("handles a user listed twice once", async () => {
    usersById({ [A]: { role: "student", status: "active" } });

    const result = await replayErasures([entry(A), entry(A)], { apply: true });

    expect(result).toMatchObject({ entries: 2, users: 1, applied: 1 });
    expect(helpers.anonymizeUserInTx).toHaveBeenCalledOnce();
  });

  it("uses the database role when it differs from the ledger's", async () => {
    usersById({ [A]: { role: "consultant", status: "active" } });

    await replayErasures([entry(A, "student")], { apply: true });

    expect(helpers.anonymizeUserInTx.mock.calls[0]?.[2]).toBe("consultant");
  });

  it("counts a user erased between the read and the transaction as already erased", async () => {
    usersById({ [A]: { role: "student", status: "active" } });
    helpers.anonymizeUserInTx.mockResolvedValue(undefined);

    const result = await replayErasures([entry(A)], { apply: true });

    expect(result).toMatchObject({ applied: 0, alreadyErased: 1 });
  });

  it("dry run counts pending erasures and writes nothing", async () => {
    usersById({ [A]: { role: "student", status: "active" } });

    const result = await replayErasures([entry(A), entry(D)], { apply: false });

    expect(result).toMatchObject({ applied: 0, pending: 1, notFound: 1 });
    expect(helpers.anonymizeUserInTx).not.toHaveBeenCalled();
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("an empty ledger does nothing", async () => {
    await expect(replayErasures([], { apply: true })).resolves.toMatchObject({
      entries: 0,
      users: 0,
    });
    expect(fakeDb.queries).toHaveLength(0);
  });
});

describe("waitFor", () => {
  it("retries until the check passes", async () => {
    const check = vi
      .fn()
      .mockRejectedValueOnce(new Error("ECONNREFUSED"))
      .mockResolvedValue(1);
    const sleep = vi.fn(() => Promise.resolve());

    await waitFor(check, { attempts: 3, delayMs: 5, sleep });

    expect(check).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(5);
  });

  it("rethrows the last error after the last attempt", async () => {
    const err = new Error("ECONNREFUSED");
    const check = vi.fn().mockRejectedValue(err);
    const sleep = vi.fn(() => Promise.resolve());

    await expect(
      waitFor(check, { attempts: 3, delayMs: 5, sleep }),
    ).rejects.toBe(err);
    expect(check).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
  });

  it("sleeps with a real timer by default", async () => {
    const check = vi
      .fn()
      .mockRejectedValueOnce(new Error("x"))
      .mockResolvedValue(1);
    await waitFor(check, { attempts: 2, delayMs: 1 });
    expect(check).toHaveBeenCalledTimes(2);
  });
});

describe("runErasureReplay", () => {
  const PATH = "/home/cmp_test/state/erasure-ledger.jsonl";
  const counts = {
    entries: 1,
    users: 1,
    applied: 1,
    pending: 0,
    alreadyErased: 0,
    notFound: 0,
    documentPurgesApplied: 0,
    documentPurgesPending: 0,
    s3KeysQueued: 2,
  };

  const setup = (
    over: Partial<Parameters<typeof runErasureReplay>[0]> = {},
  ) => {
    const calls: string[] = [];
    const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const deps = {
      argv: ["--apply"],
      resolvePath: vi.fn((): string | undefined => PATH),
      ensure: vi.fn(() => {
        calls.push("ensure");
        return Promise.resolve();
      }),
      prune: vi.fn(() => {
        calls.push("prune");
        return Promise.resolve({ kept: 1, pruned: 0 });
      }),
      read: vi.fn(() => {
        calls.push("read");
        return Promise.resolve([entry(A)]);
      }),
      ping: vi.fn(() => {
        calls.push("ping");
        return Promise.resolve();
      }),
      replay: vi.fn(() => {
        calls.push("replay");
        return Promise.resolve(counts);
      }),
      log,
      waitOptions: { attempts: 2, delayMs: 0, sleep: () => Promise.resolve() },
      ...over,
    };
    return { deps, calls, log };
  };

  it("--apply: ensures, prunes, reads, waits for the DB, replays and logs counts only", async () => {
    const { deps, calls, log } = setup();

    await expect(runErasureReplay(deps)).resolves.toBe(0);

    expect(calls).toEqual(["ensure", "prune", "read", "ping", "replay"]);
    expect(deps.replay).toHaveBeenCalledWith([entry(A)], { apply: true });
    expect(log.info).toHaveBeenCalledWith(
      { apply: true, ...counts },
      "erasure replay done",
    );
    expect(JSON.stringify(log.info.mock.calls)).not.toContain(A);
  });

  it("logs the number of pruned entries", async () => {
    const { deps, log } = setup({
      prune: vi.fn(() => Promise.resolve({ kept: 0, pruned: 4 })),
    });

    await runErasureReplay(deps);

    expect(log.info).toHaveBeenCalledWith(
      { pruned: 4 },
      "erasure ledger: pruned entries older than 30 days",
    );
  });

  it.each([[[]], [["--dry-run"]]])(
    "%j is a dry run: no ensure, no prune",
    async (argv) => {
      const { deps, calls } = setup({ argv });

      await expect(runErasureReplay(deps)).resolves.toBe(0);

      expect(calls).toEqual(["read", "ping", "replay"]);
      expect(deps.replay).toHaveBeenCalledWith([entry(A)], { apply: false });
    },
  );

  it.each([[["--force"]], [["--apply", "--dry-run"]]])(
    "rejects %j with exit 2",
    async (argv) => {
      const { deps, calls, log } = setup({ argv });

      await expect(runErasureReplay(deps)).resolves.toBe(2);
      expect(calls).toEqual([]);
      expect(log.error).toHaveBeenCalledWith(
        {},
        "usage: erasure-replay [--apply | --dry-run]",
      );
    },
  );

  it("exits 4 when the path is required but unset (production)", async () => {
    const { deps, calls } = setup({
      resolvePath: () => {
        throw new Error("ERASURE_LEDGER_PATH is required");
      },
    });

    await expect(runErasureReplay(deps)).resolves.toBe(4);
    expect(calls).toEqual([]);
  });

  it("exits 0 and does nothing when the ledger is disabled (no path outside production)", async () => {
    const { deps, calls, log } = setup({ resolvePath: () => undefined });

    await expect(runErasureReplay(deps)).resolves.toBe(0);
    expect(calls).toEqual([]);
    expect(log.warn).toHaveBeenCalled();
  });

  it("F7 test 4: a corrupt line exits 3 before touching the DB and logs the line number only", async () => {
    const { deps, calls, log } = setup({
      read: vi.fn(() => Promise.reject(new LedgerCorruptError(7))),
    });

    await expect(runErasureReplay(deps)).resolves.toBe(3);

    expect(calls).toEqual(["ensure", "prune"]);
    expect(deps.ping).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      { line: 7 },
      expect.stringContaining("refusing to start"),
    );
  });

  it("a corrupt line found by the prune also exits 3", async () => {
    const { deps } = setup({
      prune: vi.fn(() => Promise.reject(new LedgerCorruptError(2))),
    });

    await expect(runErasureReplay(deps)).resolves.toBe(3);
    expect(deps.replay).not.toHaveBeenCalled();
  });

  it("a DB failure exits 2 and logs the error class and code, not its message", async () => {
    const err = Object.assign(
      new Error(`Failed query: select ... params: ${A}`),
      { code: "57P03" },
    );
    const { deps, log } = setup({ replay: vi.fn(() => Promise.reject(err)) });

    await expect(runErasureReplay(deps)).resolves.toBe(2);

    expect(log.error).toHaveBeenCalledWith(
      { name: "Error", code: "57P03" },
      "erasure replay failed",
    );
    expect(JSON.stringify(log.error.mock.calls)).not.toContain(A);
  });

  it("exits 2 when the DB never comes up", async () => {
    const { deps } = setup({
      ping: vi.fn(() => Promise.reject(new Error("ECONNREFUSED"))),
    });

    await expect(runErasureReplay(deps)).resolves.toBe(2);
    expect(deps.ping).toHaveBeenCalledTimes(2);
    expect(deps.replay).not.toHaveBeenCalled();
  });

  it("summarises a non-Error rejection", async () => {
    const { deps, log } = setup({
      // eslint-disable-next-line @typescript-eslint/prefer-promise-reject-errors
      ensure: vi.fn(() => Promise.reject("boom")),
    });

    await expect(runErasureReplay(deps)).resolves.toBe(2);
    expect(log.error).toHaveBeenCalledWith(
      { name: "string", code: undefined },
      "erasure replay failed",
    );
  });
});

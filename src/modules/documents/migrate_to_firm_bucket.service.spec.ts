// Migration against mocked S3 clients and an in-memory store: synthetic data
// only, no AWS and no database (AKK-810 A6).
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  NotFound,
  PutObjectCommand,
  S3Client,
} from "@aws-sdk/client-s3";
import { createHash } from "node:crypto";
import { Readable } from "node:stream";
import { mockClient } from "aws-sdk-client-mock";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", () => ({ db: {} }));

import {
  migrateDocuments,
  type MigrationDocument,
  type MigrationStore,
} from "./migrate_to_firm_bucket.service.js";

const ownMock = mockClient(S3Client);
// One mock covers both clients; calls are told apart by Bucket.
const OWN = "own-bucket";
const FIRM = "firm-bucket";
const own = { client: new S3Client({ region: "eu-central-1" }), bucket: OWN };
const firm = { client: new S3Client({ region: "eu-central-1" }), bucket: FIRM };

const bytes = (id: string) => Buffer.from(`synthetic content ${id}`);
const sha = (b: Buffer) => createHash("sha256").update(b).digest("base64");

const doc = (id: string): MigrationDocument => ({
  id,
  studentId: "stu",
  documentKey: `private/students/stu/documents/doc-${id}.pdf`,
  sizeBytes: bytes(id).length,
});
const idOf = (key: string | undefined) => /doc-(\w+)\.pdf/.exec(key ?? "")![1]!;

const makeStore = (docs: MigrationDocument[], commitResult = true) => {
  const pending = [...docs];
  const committed: string[] = [];
  const store: MigrationStore = {
    listBatch: (afterId, limit) =>
      Promise.resolve(
        pending.filter((d) => !afterId || d.id > afterId).slice(0, limit),
      ),
    commit: (d) => {
      if (commitResult) {
        committed.push(d.id);
        pending.splice(pending.indexOf(d), 1);
      }
      return Promise.resolve(commitResult);
    },
  };
  return { store, committed, pending };
};

const firmStore = new Map<string, { sha: string; size: number }>();

beforeEach(() => {
  ownMock.reset();
  firmStore.clear();
  ownMock.on(HeadObjectCommand).callsFake((input: { Bucket: string; Key: string }) => {
    if (input.Bucket === OWN) {
      return { ContentLength: bytes(idOf(input.Key)).length, ContentType: "application/pdf" };
    }
    const copy = firmStore.get(input.Key);
    if (!copy) throw new NotFound({ message: "", $metadata: {} });
    return { ContentLength: copy.size, ChecksumSHA256: copy.sha };
  });
  ownMock.on(GetObjectCommand).callsFake((input: { Key: string }) => ({
    Body: Readable.from([bytes(idOf(input.Key))]),
  }));
  ownMock.on(PutObjectCommand).callsFake((input: { Key: string; ChecksumSHA256: string; ContentLength: number }) => {
    firmStore.set(input.Key, { sha: input.ChecksumSHA256, size: input.ContentLength });
    return {};
  });
  ownMock.on(DeleteObjectCommand).callsFake((input: { Key: string }) => {
    firmStore.delete(input.Key);
    return {};
  });
});

const run = (store: MigrationStore, over: Partial<Parameters<typeof migrateDocuments>[0]> = {}) =>
  migrateDocuments({ store, own, firm, apply: true, ...over });

describe("migrateDocuments", () => {
  it("dry run (the default) reads and writes nothing", async () => {
    const { store, committed } = makeStore([doc("a"), doc("b")]);

    const result = await migrateDocuments({ store, own, firm });

    expect(result).toMatchObject({ apply: false, scanned: 2, migrated: 2 });
    expect(ownMock.calls()).toHaveLength(0);
    expect(committed).toEqual([]);
  });

  it("copies with a SHA-256 the destination verifies, then commits", async () => {
    const { store, committed } = makeStore([doc("a")]);

    const result = await run(store);

    expect(result).toMatchObject({ scanned: 1, migrated: 1, failed: {} });
    const put = ownMock.commandCalls(PutObjectCommand)[0]!.args[0].input;
    expect(put).toMatchObject({
      Bucket: FIRM,
      Key: doc("a").documentKey,
      ChecksumSHA256: sha(bytes("a")),
      ContentLength: bytes("a").length,
      ServerSideEncryption: "AES256",
    });
    expect(
      ownMock.commandCalls(HeadObjectCommand).some((c) => c.args[0].input.ChecksumMode === "ENABLED"),
    ).toBe(true);
    expect(committed).toEqual(["a"]);
    // never deletes the source itself: the queue does that after commit
    expect(ownMock.commandCalls(DeleteObjectCommand)).toHaveLength(0);
  });

  it("aborts an object whose copy fails the checksum, keeps going, and cleans the copy", async () => {
    const { store, committed } = makeStore([doc("a"), doc("b")]);
    ownMock.on(PutObjectCommand).callsFake((input: { Key: string; ContentLength: number }) => {
      // object "a" arrives with different bytes
      firmStore.set(input.Key, { sha: idOf(input.Key) === "a" ? "other" : sha(bytes("b")), size: input.ContentLength });
      return {};
    });

    const result = await run(store);

    expect(result.failed).toEqual({ checksum_mismatch: 1 });
    expect(result.failedIds).toEqual(["a"]);
    expect(committed).toEqual(["b"]);
    expect(firmStore.has(doc("a").documentKey)).toBe(false);
    expect(firmStore.has(doc("b").documentKey)).toBe(true);
  });

  it("refuses an object whose size differs from the row", async () => {
    const { store, committed } = makeStore([{ ...doc("a"), sizeBytes: 1 }]);

    const result = await run(store);

    expect(result.failed).toEqual({ size_mismatch: 1 });
    expect(ownMock.commandCalls(PutObjectCommand)).toHaveLength(0);
    expect(committed).toEqual([]);
  });

  it("counts a missing source and a key outside the owner's prefix as failures", async () => {
    const { store } = makeStore([
      doc("a"),
      { ...doc("b"), documentKey: "private/students/someone-else/documents/doc-b.pdf" },
    ]);
    ownMock.on(HeadObjectCommand, { Bucket: OWN, Key: doc("a").documentKey }).rejects(new NotFound({ message: "", $metadata: {} }));

    const result = await run(store);

    expect(result.failed).toEqual({ source_missing: 1, key_mismatch: 1 });
  });

  it("an interrupted run resumes: finished rows are not touched, the rest completes", async () => {
    const { store, committed } = makeStore([doc("a"), doc("b"), doc("c")]);
    const controller = new AbortController();
    const origCommit = store.commit;
    store.commit = async (d) => {
      const ok = await origCommit(d);
      if (d.id === "a") controller.abort(); // killed after the first object
      return ok;
    };

    const first = await run(store, { signal: controller.signal });
    expect(first.migrated).toBe(1);
    expect(committed).toEqual(["a"]);
    ownMock.resetHistory();

    const second = await run({ ...store, commit: origCommit });

    expect(second.migrated).toBe(2);
    expect(committed).toEqual(["a", "b", "c"]);
    const copiedAgain = ownMock.commandCalls(PutObjectCommand).map((c) => idOf(c.args[0].input.Key));
    expect(copiedAgain).toEqual(["b", "c"]);
  });

  it("is idempotent: a re-run after completion copies nothing", async () => {
    const { store } = makeStore([doc("a")]);
    await run(store);
    ownMock.resetHistory();

    const again = await run(store);

    expect(again).toMatchObject({ scanned: 0, migrated: 0 });
    expect(ownMock.calls()).toHaveLength(0);
  });

  it("drops the copy when the row changed meanwhile (not committed)", async () => {
    const { store } = makeStore([doc("a")], false);

    const result = await run(store);

    expect(result).toMatchObject({ migrated: 0, raced: 1 });
    expect(firmStore.has(doc("a").documentKey)).toBe(false);
  });

  it("honours the limit and the batch size", async () => {
    const { store, committed } = makeStore([doc("a"), doc("b"), doc("c")]);

    await run(store, { limit: 2, batchSize: 1 });

    expect(committed).toEqual(["a", "b"]);
  });

  it("logs counts and ids, never file names or keys", async () => {
    const { store } = makeStore([{ ...doc("a"), sizeBytes: 1 }]);
    const log = { info: vi.fn(), warn: vi.fn() };

    await run(store, { log });

    const logged = JSON.stringify([log.info.mock.calls, log.warn.mock.calls]);
    expect(logged).not.toContain("private/");
    expect(logged).not.toContain(".pdf");
  });
});

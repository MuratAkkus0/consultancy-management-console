// Integration test against a real Postgres (AKK-542, fix-plan §2 F7 tests 1,
// 2 and 3). Skipped unless TEST_DATABASE_URL is set; it migrates and
// TRUNCATES that database, so it refuses anything that is not on localhost.
//
//   TEST_DATABASE_URL=postgresql://test@localhost:55432/akk_test npm test
//
// The ledger is a real file in a temp directory. The restore is simulated at
// row level: the rows of the three students are saved before the erasure and
// written back afterwards, which is what pg_restore of an older dump does to
// them. S3 is never touched (storage.deleteObject is mocked).
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, inArray, sql } from "drizzle-orm";
import type { Express, NextFunction, Request, Response } from "express";
import request from "supertest";
import {
  afterAll,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import type * as DbModule from "../db/index.js";
import type * as LedgerModule from "./erasure-ledger.js";
import type * as ReplayModule from "./erasure-replay.js";
import type { anonymizeUser as AnonymizeFn } from "./service-helpers.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const isLocal = (url: string) =>
  ["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(url).hostname);

describe.skipIf(!TEST_DATABASE_URL)(
  "erasure ledger + replay (Postgres)",
  () => {
    let db: typeof DbModule.db;
    let schema: typeof DbModule;
    let closeDb: () => Promise<void>;
    let ledger: typeof LedgerModule;
    let replay: typeof ReplayModule;
    let anonymizeUser: typeof AnonymizeFn;
    let app: Express;

    let dir: string;
    let ledgerPath: string;
    let students: string[];
    let docTypeId: string;

    const keysOf = (id: string) => [
      `private/students/${id}/documents/passport.pdf`,
      `private/students/${id}/documents/diploma.pdf`,
    ];

    const createStudent = async (n: number) => {
      const id = randomUUID();
      await db.insert(schema.users).values({
        id,
        name: `Synthetic Student ${n}`,
        firstName: "Synthetic",
        lastName: `Student${n}`,
        email: `synthetic-${n}-${id}@example.test`,
        phone: "+490000000",
        role: "student",
      });
      await db
        .insert(schema.studentProfilesTable)
        .values({ userId: id, passportNumber: `P${n}000000` });
      await db.insert(schema.documentsTable).values(
        keysOf(id).map((documentKey, i) => ({
          studentId: id,
          uploadedById: id,
          documentTypeId: docTypeId,
          documentName: `file-${i}.pdf`,
          documentKey,
          mimeType: "application/pdf",
          sizeBytes: 1024,
        })),
      );
      return id;
    };

    // What a dump holds for these users.
    const snapshot = async (ids: string[]) => ({
      users: await db
        .select()
        .from(schema.users)
        .where(inArray(schema.users.id, ids)),
      profiles: await db
        .select()
        .from(schema.studentProfilesTable)
        .where(inArray(schema.studentProfilesTable.userId, ids)),
      documents: await db
        .select()
        .from(schema.documentsTable)
        .where(inArray(schema.documentsTable.studentId, ids)),
    });

    // pg_restore --clean of that dump: the rows come back as they were, and the
    // deletion queue is as empty as it was when the dump was taken.
    const restore = async (snap: Awaited<ReturnType<typeof snapshot>>) => {
      const ids = snap.users.map((u) => u.id);
      await db
        .delete(schema.documentsTable)
        .where(inArray(schema.documentsTable.studentId, ids));
      await db
        .delete(schema.studentProfilesTable)
        .where(inArray(schema.studentProfilesTable.userId, ids));
      await db.delete(schema.users).where(inArray(schema.users.id, ids));
      await db.execute(sql`TRUNCATE s3_deletion_queues`);
      await db.insert(schema.users).values(snap.users);
      await db.insert(schema.studentProfilesTable).values(snap.profiles);
      await db.insert(schema.documentsTable).values(snap.documents);
    };

    const userRow = async (id: string) =>
      (await db.select().from(schema.users).where(eq(schema.users.id, id)))[0]!;
    const profilesOf = async (id: string) =>
      (
        await db
          .select()
          .from(schema.studentProfilesTable)
          .where(eq(schema.studentProfilesTable.userId, id))
      ).length;
    const documentsOf = async (id: string) =>
      (
        await db
          .select()
          .from(schema.documentsTable)
          .where(eq(schema.documentsTable.studentId, id))
      ).length;
    const queuedKeys = async () =>
      (await db.select().from(schema.s3DeletionQueuesTable))
        .map((r) => r.objectKey)
        .sort();

    beforeAll(async () => {
      if (!isLocal(TEST_DATABASE_URL!)) {
        throw new Error("TEST_DATABASE_URL must point at localhost");
      }
      dir = await mkdtemp(join(tmpdir(), "erasure-ledger-db-"));
      ledgerPath = join(dir, "state", "erasure-ledger.jsonl");
      process.env.DATABASE_URL = TEST_DATABASE_URL;
      process.env.ERASURE_LEDGER_PATH = ledgerPath;
      vi.resetModules();

      vi.doMock("./storage.js", () => ({
        storage: { deleteObject: vi.fn(() => Promise.resolve()) },
        storageHealth: { isRevoked: () => false },
      }));
      // The caller is whoever x-test-user-id names, as an active student.
      vi.doMock("../middleware/auth.middleware.js", () => ({
        requireAuth: (req: Request, _res: Response, next: NextFunction) => {
          req.user = {
            id: req.header("x-test-user-id"),
            role: "student",
            status: "active",
          } as NonNullable<Request["user"]>;
          next();
        },
      }));

      schema = await import("../db/index.js");
      db = schema.db;
      closeDb = schema.closeDb;
      const { migrate } = await import("drizzle-orm/node-postgres/migrator");
      await migrate(db, { migrationsFolder: "./src/db/migrations" });

      ledger = await import("./erasure-ledger.js");
      replay = await import("./erasure-replay.js");
      ({ anonymizeUser } = await import("./service-helpers.js"));
      ({ app } = await import("../app.js"));
    }, 60_000);

    afterAll(async () => {
      await closeDb?.();
      delete process.env.ERASURE_LEDGER_PATH;
      vi.doUnmock("./storage.js");
      vi.doUnmock("../middleware/auth.middleware.js");
      await chmod(ledgerPath, 0o600).catch(() => undefined);
      await rm(dir, { recursive: true, force: true });
    });

    beforeEach(async () => {
      await db.execute(
        sql`TRUNCATE s3_deletion_queues, documents, document_types, student_profiles, user_consents, users CASCADE`,
      );
      await rm(join(dir, "state"), { recursive: true, force: true });
      await ledger.ensureLedger(ledgerPath);
      const [docType] = await db
        .insert(schema.documentTypesTable)
        .values({ code: "passport", name: "Passport" })
        .returning();
      docTypeId = docType!.id;
      students = [
        await createStudent(1),
        await createStudent(2),
        await createStudent(3),
      ];
    });

    it("F7 test 1: snapshot -> erase 2 -> restore -> replay keeps both erased, queues their keys, leaves the third alone", async () => {
      const [s1, s2, s3] = students as [string, string, string];
      const snap = await snapshot(students);

      // Erase two: one through the API, one through the service.
      const res = await request(app)
        .delete("/api/v1/me/permanent")
        .set("x-test-user-id", s1);
      expect(res.status).toBe(200);
      await anonymizeUser(s2, "student");
      expect(
        (await ledger.readLedger(ledgerPath)).map((e) => e.userId),
      ).toEqual([s1, s2]);

      // Restore the dump taken before both erasures: they are undone.
      await restore(snap);
      expect((await userRow(s1)).status).toBe("active");
      expect((await userRow(s2)).email).toContain("synthetic-2");
      expect(await queuedKeys()).toEqual([]);

      // The backend's ExecStartPre.
      const result = await replay.replayErasures(
        await ledger.readLedger(ledgerPath),
        { apply: true },
      );
      expect(result).toEqual({
        entries: 2,
        users: 2,
        applied: 2,
        pending: 0,
        alreadyErased: 0,
        notFound: 0,
        documentPurgesApplied: 0,
        documentPurgesPending: 0,
        s3KeysQueued: 4,
      });

      for (const [id, n] of [
        [s1, 1],
        [s2, 2],
      ] as const) {
        const row = await userRow(id);
        expect(row).toMatchObject({
          status: "deleted",
          name: "Deleted User",
          email: `deleted+${id}@deleted.invalid`,
          phone: null,
        });
        expect(JSON.stringify(row)).not.toContain(`Student${n}`);
        expect(await profilesOf(id)).toBe(0);
        expect(await documentsOf(id)).toBe(0);
      }
      expect(await queuedKeys()).toEqual([...keysOf(s1), ...keysOf(s2)].sort());

      // The third student is untouched.
      expect(await userRow(s3)).toMatchObject({
        status: "active",
        lastName: "Student3",
      });
      expect(await documentsOf(s3)).toBe(2);

      // Idempotent: a second start changes nothing and writes no ledger line.
      const again = await replay.replayErasures(
        await ledger.readLedger(ledgerPath),
        { apply: true },
      );
      expect(again).toMatchObject({ applied: 0, alreadyErased: 2 });
      expect(await queuedKeys()).toHaveLength(4);
      expect(await ledger.readLedger(ledgerPath)).toHaveLength(2);
    });

    it("F7 test 1 (job): the runner with the real ledger reports counts only", async () => {
      const [s1] = students as [string];
      const snap = await snapshot(students);
      await anonymizeUser(s1, "student");
      await restore(snap);

      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
      const code = await replay.runErasureReplay({
        argv: ["--apply"],
        resolvePath: ledger.resolveLedgerPath,
        ensure: ledger.ensureLedger,
        prune: (p) => ledger.pruneLedger(p),
        read: ledger.readLedger,
        ping: () => db.execute(sql`select 1`),
        replay: replay.replayErasures,
        log,
      });

      expect(code).toBe(0);
      expect((await userRow(s1)).status).toBe("deleted");
      const logged = JSON.stringify(log.info.mock.calls);
      expect(logged).toContain('"applied":1');
      expect(logged).not.toContain(s1);
      expect(logged).not.toContain("@");
    });

    it("F7 test 2: the ledger holds only the five keys, no e-mail or name, mode 600", async () => {
      const [s1, s2] = students as [string, string];
      await anonymizeUser(s1, "student");
      await anonymizeUser(s2, "student");

      const text = await readFile(ledgerPath, "utf8");
      expect(text).not.toContain("@");
      expect(text).not.toMatch(/Synthetic|Student\d|Deleted User|\+49/);
      for (const line of text.trimEnd().split("\n")) {
        expect(Object.keys(JSON.parse(line) as object)).toEqual([
          "v",
          "ts",
          "userId",
          "role",
          "action",
        ]);
      }
      expect((await stat(ledgerPath)).mode & 0o777).toBe(0o600);
    });

    it.skipIf(process.getuid?.() === 0)(
      "F7 test 3: a read-only ledger makes the erasure API return 500 and the user is NOT anonymised",
      async () => {
        const [s1] = students as [string];
        await chmod(ledgerPath, 0o400);

        const res = await request(app)
          .delete("/api/v1/me/permanent")
          .set("x-test-user-id", s1);

        expect(res.status).toBe(500);
        expect(await userRow(s1)).toMatchObject({
          status: "active",
          lastName: "Student1",
        });
        expect(await documentsOf(s1)).toBe(2);
        expect(await profilesOf(s1)).toBe(1);
        expect(await queuedKeys()).toEqual([]);
        await chmod(ledgerPath, 0o600);
        expect(await ledger.readLedger(ledgerPath)).toEqual([]);
      },
    );
  },
);

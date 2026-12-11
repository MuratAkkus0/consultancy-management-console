// Integration test against a real Postgres. CI has no database, so this file
// is skipped unless TEST_DATABASE_URL is set. It migrates and TRUNCATES that
// database, so it refuses anything that is not on localhost.
//
//   TEST_DATABASE_URL=postgresql://test@localhost:55432/akk_test npm test
//
// S3 is never touched: storage.deleteObject is mocked.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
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
import type * as DbModule from "../../db/index.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const isLocal = (url: string) =>
  ["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(url).hostname);

const deleteObject = vi.fn<(key: string) => Promise<void>>();

describe.skipIf(!TEST_DATABASE_URL)("s3 deletion worker (Postgres)", () => {
  let db: typeof DbModule.db;
  let schema: typeof DbModule;
  let closeDb: () => Promise<void>;
  let processS3DeletionQueue: () => Promise<number>;
  let app: Express;

  beforeAll(async () => {
    if (!isLocal(TEST_DATABASE_URL!)) {
      throw new Error("TEST_DATABASE_URL must point at localhost");
    }
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    vi.resetModules();

    vi.doMock("../../lib/storage.js", () => ({
      storage: { deleteObject },
      storageHealth: { isRevoked: () => false },
    }));
    // Stand-in for the Better Auth session lookup: the caller is whoever the
    // x-test-user-id header names, as an active student.
    vi.doMock("../../middleware/auth.middleware.js", () => ({
      requireAuth: (req: Request, _res: Response, next: NextFunction) => {
        req.user = {
          id: req.header("x-test-user-id"),
          role: "student",
          status: "active",
        } as NonNullable<Request["user"]>;
        next();
      },
    }));

    schema = await import("../../db/index.js");
    db = schema.db;
    closeDb = schema.closeDb;

    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    await migrate(db, { migrationsFolder: "./src/db/migrations" });

    ({ processS3DeletionQueue } =
      await import("./s3_deletion_worker.service.js"));
    ({ app } = await import("../../app.js"));
  }, 60_000); // cold import of the whole app plus migrations

  afterAll(async () => {
    await closeDb?.();
    vi.doUnmock("../../lib/storage.js");
    vi.doUnmock("../../middleware/auth.middleware.js");
  });

  beforeEach(async () => {
    deleteObject.mockReset();
    await db.execute(
      sql`TRUNCATE s3_deletion_queues, documents, document_types, users CASCADE`,
    );
  });

  const queueRows = () => db.select().from(schema.s3DeletionQueuesTable);

  it("(a) deletes queued objects and empties the table", async () => {
    deleteObject.mockResolvedValue(undefined);
    await db
      .insert(schema.s3DeletionQueuesTable)
      .values([{ objectKey: "k/1" }, { objectKey: "k/2" }]);

    await expect(processS3DeletionQueue()).resolves.toBe(2);

    expect(deleteObject.mock.calls.map(([key]) => key).sort()).toEqual([
      "k/1",
      "k/2",
    ]);
    await expect(queueRows()).resolves.toHaveLength(0);
  });

  it("(b) keeps a failed row with attempts+1, later next_attempt_at and last_error", async () => {
    deleteObject.mockRejectedValue(new Error("AccessDenied"));
    await db.insert(schema.s3DeletionQueuesTable).values({ objectKey: "k/1" });
    const before = Date.now();

    await expect(processS3DeletionQueue()).resolves.toBe(0);

    const [queued] = await queueRows();
    expect(queued!.attempts).toBe(1);
    expect(queued!.lastError).toBe("Error: AccessDenied");
    expect(queued!.nextAttemptAt.getTime()).toBeGreaterThan(before + 60_000);

    // Not due yet: a second run leaves it alone.
    await expect(processS3DeletionQueue()).resolves.toBe(0);
    expect(deleteObject).toHaveBeenCalledTimes(1);
  });

  it("(d) DELETE /api/v1/me/permanent enqueues the student's documents and one run deletes them", async () => {
    deleteObject.mockResolvedValue(undefined);
    const studentId = randomUUID();
    await db.insert(schema.users).values({
      id: studentId,
      name: "Test Student",
      firstName: "Test",
      lastName: "Student",
      email: `${studentId}@example.test`,
      role: "student",
    });
    const [docType] = await db
      .insert(schema.documentTypesTable)
      .values({ code: "passport", name: "Passport" })
      .returning();
    const keys = [1, 2, 3].map(
      (n) => `private/students/${studentId}/documents/passport-${n}.pdf`,
    );
    await db.insert(schema.documentsTable).values(
      keys.map((documentKey, n) => ({
        studentId,
        uploadedById: studentId,
        documentTypeId: docType!.id,
        documentName: `file-${n}.pdf`,
        documentKey,
        mimeType: "application/pdf",
        sizeBytes: 1024,
      })),
    );

    const res = await request(app)
      .delete("/api/v1/me/permanent")
      .set("x-test-user-id", studentId);
    expect(res.status).toBe(200);

    const queued = await queueRows();
    expect(queued.map((r) => r.objectKey).sort()).toEqual([...keys].sort());
    expect(deleteObject).not.toHaveBeenCalled();

    await expect(processS3DeletionQueue()).resolves.toBe(3);

    expect(deleteObject.mock.calls.map(([key]) => key).sort()).toEqual(
      [...keys].sort(),
    );
    await expect(queueRows()).resolves.toHaveLength(0);
  });
});

// Integration test against a real Postgres (skipped unless TEST_DATABASE_URL
// is set, like the other *.db.spec.ts files; CI's db-integration job runs it).
// AKK-810 (Aegis): after a migration the same key lives in the own and the
// firm bucket. Both deletions must be queued and drained; the pending own-
// bucket row must not swallow the firm-bucket one.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type * as DbModule from "../../db/index.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const OWN = "ci-bucket";
const FIRM = "firm-bucket";

const deleted: { key: string; bucket: string | null | undefined }[] = [];
let failDeletes = false;

describe.skipIf(!TEST_DATABASE_URL)("deletion queue with two buckets (Postgres)", () => {
  let schema: typeof DbModule;
  let studentId: string;
  let docTypeId: string;
  let hardDeleteById: (id: string) => Promise<unknown>;
  let processQueue: () => Promise<number>;
  let cleanup: () => Promise<unknown>;
  let commitMigration: (doc: {
    id: string;
    studentId: string;
    documentKey: string;
    sizeBytes: number;
  }) => Promise<boolean>;

  beforeAll(async () => {
    if (!["localhost", "127.0.0.1"].includes(new URL(TEST_DATABASE_URL!).hostname)) {
      throw new Error("TEST_DATABASE_URL must point at localhost");
    }
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    vi.resetModules();
    vi.doMock("../../lib/storage.js", () => ({
      URL_TTL_SECONDS: 120,
      storageHealth: { state: () => "ok" },
      storage: {
        deleteObject: (key: string, bucket?: string | null) => {
          if (failDeletes) return Promise.reject(new Error("down"));
          deleted.push({ key, bucket });
          return Promise.resolve();
        },
        documentsBucket: () => null,
        assertAvailable: () => undefined,
      },
    }));
    vi.doMock("./documents.notifications.js", () => ({
      notifyDocumentUploaded: vi.fn(),
      notifyDocumentReviewed: vi.fn(),
    }));

    schema = await import("../../db/index.js");
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    await migrate(schema.db, { migrationsFolder: "./src/db/migrations" });

    hardDeleteById = (await import("./documents.service.js")).documentsService.hardDeleteById;
    processQueue = (await import("./s3_deletion_worker.service.js")).processS3DeletionQueue;
    cleanup = (await import("./pending_upload_cleanup.service.js")).cleanupPendingUploads;
    commitMigration = (await import("./migrate_to_firm_bucket.service.js")).createDbMigrationStore(OWN, FIRM).commit;
  }, 60_000);

  afterAll(async () => {
    await schema?.closeDb();
  });

  beforeEach(async () => {
    deleted.length = 0;
    failDeletes = false;
    await schema.db.execute(
      sql`TRUNCATE s3_deletion_queues, documents, document_types, invoices, users CASCADE`,
    );
    studentId = randomUUID();
    await schema.db.insert(schema.users).values({
      id: studentId,
      name: "Test Student",
      firstName: "Test",
      lastName: "Student",
      email: `${studentId}@example.test`,
      role: "student",
    });
    const [type] = await schema.db
      .insert(schema.documentTypesTable)
      .values({ code: "passport", name: "Passport" })
      .returning();
    docTypeId = type!.id;
  });

  const addDocument = async (over: Record<string, unknown> = {}) => {
    const id = randomUUID();
    const documentKey = `private/students/${studentId}/documents/${id}.pdf`;
    await schema.db.insert(schema.documentsTable).values({
      id,
      studentId,
      uploadedById: studentId,
      documentTypeId: docTypeId,
      documentName: "file.pdf",
      documentKey,
      mimeType: "application/pdf",
      sizeBytes: 10,
      status: "uploaded",
      ...over,
    });
    return { id, documentKey, studentId, sizeBytes: 10 };
  };

  const queueRows = () =>
    schema.db.select().from(schema.s3DeletionQueuesTable);

  it("hard delete after a migration queues the firm copy next to the pending own-bucket row, and both drain", async () => {
    const doc = await addDocument();
    await expect(commitMigration(doc)).resolves.toBe(true);
    // the own-bucket deletion is still queued (worker has not run yet)
    expect((await queueRows()).map((r) => r.bucket)).toEqual([OWN]);

    failDeletes = true; // the immediate S3 delete fails, so the queue is used
    await hardDeleteById(doc.id);
    failDeletes = false;

    const rows = await queueRows();
    expect(rows.map((r) => r.bucket).sort()).toEqual([FIRM, OWN].sort());
    expect(new Set(rows.map((r) => r.objectKey))).toEqual(new Set([doc.documentKey]));

    await schema.db
      .update(schema.s3DeletionQueuesTable)
      .set({ nextAttemptAt: new Date(0) });
    await expect(processQueue()).resolves.toBe(2);
    expect(deleted.map((d) => d.bucket).sort()).toEqual([FIRM, OWN].sort());
    expect(await queueRows()).toHaveLength(0);
  });

  it("pending cleanup queues a firm row even when the own-bucket row for the same key is queued", async () => {
    const doc = await addDocument({
      status: "pending",
      bucket: FIRM,
      createdAt: new Date(Date.now() - 24 * 3_600_000),
    });
    await schema.db
      .insert(schema.s3DeletionQueuesTable)
      .values({ objectKey: doc.documentKey, bucket: OWN });

    await cleanup();

    const rows = await queueRows();
    expect(rows.map((r) => r.bucket).sort()).toEqual([FIRM, OWN].sort());
  });

  it("the same (key, own bucket) pair is still deduplicated", async () => {
    const key = `private/students/${studentId}/documents/x.pdf`;
    const insert = () =>
      schema.db
        .insert(schema.s3DeletionQueuesTable)
        .values({ objectKey: key })
        .onConflictDoNothing({
          target: [
            schema.s3DeletionQueuesTable.objectKey,
            schema.s3DeletionQueuesTable.bucket,
          ],
        });
    await insert();
    await insert();
    expect(
      await schema.db
        .select()
        .from(schema.s3DeletionQueuesTable)
        .where(eq(schema.s3DeletionQueuesTable.objectKey, key)),
    ).toHaveLength(1);
  });
});

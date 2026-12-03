// Integration test against a real Postgres. CI has no database, so this file
// is skipped unless TEST_DATABASE_URL is set. It migrates and TRUNCATES that
// database, so it refuses anything that is not on localhost.
//
//   TEST_DATABASE_URL=postgresql://test@localhost:55432/akk_test npm test
//
// S3 is never touched: the job only writes to the deletion queue.
import { randomUUID } from "node:crypto";
import { sql } from "drizzle-orm";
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
import type { cleanupPendingUploads as CleanupFn } from "./pending_upload_cleanup.service.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const isLocal = (url: string) =>
  ["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(url).hostname);

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

describe.skipIf(!TEST_DATABASE_URL)("pending upload cleanup (Postgres)", () => {
  let db: typeof DbModule.db;
  let schema: typeof DbModule;
  let closeDb: () => Promise<void>;
  let cleanupPendingUploads: typeof CleanupFn;

  let studentId: string;
  let docTypeId: string;

  beforeAll(async () => {
    if (!isLocal(TEST_DATABASE_URL!)) {
      throw new Error("TEST_DATABASE_URL must point at localhost");
    }
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    vi.resetModules();

    schema = await import("../../db/index.js");
    db = schema.db;
    closeDb = schema.closeDb;

    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    await migrate(db, { migrationsFolder: "./src/db/migrations" });

    ({ cleanupPendingUploads } =
      await import("./pending_upload_cleanup.service.js"));
  }, 60_000);

  afterAll(async () => {
    await closeDb?.();
  });

  beforeEach(async () => {
    await db.execute(
      sql`TRUNCATE s3_deletion_queues, documents, document_types, invoices, users CASCADE`,
    );
    studentId = randomUUID();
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
    docTypeId = docType!.id;
  });

  const addDocument = async ({
    ageMs,
    status = "pending",
  }: {
    ageMs: number;
    status?: "pending" | "uploaded";
  }) => {
    const id = randomUUID();
    const documentKey = `private/students/${studentId}/documents/${id}.pdf`;
    const createdAt = new Date(Date.now() - ageMs);
    await db.insert(schema.documentsTable).values({
      id,
      studentId,
      uploadedById: studentId,
      documentTypeId: docTypeId,
      documentName: "file.pdf",
      documentKey,
      mimeType: "application/pdf",
      sizeBytes: 1024,
      status,
      createdAt,
      updatedAt: createdAt,
    });
    return { id, documentKey };
  };

  const addInvoice = async ({
    ageMs,
    uploadStatus = "pending",
  }: {
    ageMs: number;
    uploadStatus?: "pending" | "uploaded";
  }) => {
    const id = randomUUID();
    const fileKey = `private/invoices/2026/12/${id}.pdf`;
    const createdAt = new Date(Date.now() - ageMs);
    await db.insert(schema.invoicesTable).values({
      id,
      type: "expense",
      title: "Office rent",
      amount: "100.00",
      invoiceDate: new Date("2026-12-01T00:00:00Z"),
      fileKey,
      fileName: "rent.pdf",
      mimeType: "application/pdf",
      sizeBytes: 2048,
      uploadStatus,
      createdAt,
      updatedAt: createdAt,
    });
    return { id, fileKey };
  };

  const document = async (id: string) =>
    db.query.documentsTable.findFirst({
      where: (t, { eq }) => eq(t.id, id),
    });
  const invoice = async (id: string) =>
    db.query.invoicesTable.findFirst({ where: (t, { eq }) => eq(t.id, id) });
  const queuedKeys = async () =>
    (await db.select().from(schema.s3DeletionQueuesTable))
      .map((r) => r.objectKey)
      .sort();

  it("(1) soft-deletes a stale pending document and queues its key", async () => {
    const stale = await addDocument({ ageMs: 2 * HOUR });

    await expect(cleanupPendingUploads()).resolves.toEqual({
      documents: 1,
      invoices: 0,
    });

    const row = await document(stale.id);
    expect(row).toBeDefined();
    expect(row!.deletedAt).toBeInstanceOf(Date);
    expect(row!.status).toBe("pending");
    await expect(queuedKeys()).resolves.toEqual([stale.documentKey]);
  });

  it("(1b) removes a stale pending invoice and queues its key", async () => {
    const stale = await addInvoice({ ageMs: 2 * HOUR });

    await expect(cleanupPendingUploads()).resolves.toEqual({
      documents: 0,
      invoices: 1,
    });

    await expect(invoice(stale.id)).resolves.toBeUndefined();
    await expect(queuedKeys()).resolves.toEqual([stale.fileKey]);
  });

  it("(2) leaves fresh pending rows alone", async () => {
    // Past the 5 min URL lifetime but inside the default 1 h margin.
    const doc = await addDocument({ ageMs: 30 * MINUTE });
    const inv = await addInvoice({ ageMs: 30 * MINUTE });

    await expect(cleanupPendingUploads()).resolves.toEqual({
      documents: 0,
      invoices: 0,
    });

    expect((await document(doc.id))!.deletedAt).toBeNull();
    expect((await invoice(inv.id))!.deletedAt).toBeNull();
    await expect(queuedKeys()).resolves.toEqual([]);
  });

  it("(3) leaves confirmed (uploaded) rows alone, however old", async () => {
    const doc = await addDocument({
      ageMs: 30 * 24 * HOUR,
      status: "uploaded",
    });
    const inv = await addInvoice({
      ageMs: 30 * 24 * HOUR,
      uploadStatus: "uploaded",
    });

    await expect(cleanupPendingUploads()).resolves.toEqual({
      documents: 0,
      invoices: 0,
    });

    expect((await document(doc.id))!.deletedAt).toBeNull();
    expect((await invoice(inv.id))!.deletedAt).toBeNull();
    await expect(queuedKeys()).resolves.toEqual([]);
  });

  it("(4) is idempotent: a second run changes and queues nothing", async () => {
    const doc = await addDocument({ ageMs: 2 * HOUR });
    await addInvoice({ ageMs: 2 * HOUR });

    await cleanupPendingUploads();
    const keysAfterFirst = await queuedKeys();
    const deletedAt = (await document(doc.id))!.deletedAt;

    await expect(cleanupPendingUploads()).resolves.toEqual({
      documents: 0,
      invoices: 0,
    });
    await expect(queuedKeys()).resolves.toEqual(keysAfterFirst);
    expect((await document(doc.id))!.deletedAt).toEqual(deletedAt);
  });

  it("(4b) does not fail when a key is already queued", async () => {
    const stale = await addDocument({ ageMs: 2 * HOUR });
    await db
      .insert(schema.s3DeletionQueuesTable)
      .values({ objectKey: stale.documentKey });

    await expect(cleanupPendingUploads()).resolves.toEqual({
      documents: 1,
      invoices: 0,
    });
    await expect(queuedKeys()).resolves.toEqual([stale.documentKey]);
  });

  it("(4c) leaves already soft-deleted pending rows alone", async () => {
    const { id } = await addDocument({ ageMs: 2 * HOUR });
    const deletedAt = new Date(Date.now() - HOUR);
    await db
      .update(schema.documentsTable)
      .set({ deletedAt })
      .where(sql`id = ${id}`);

    await expect(cleanupPendingUploads()).resolves.toEqual({
      documents: 0,
      invoices: 0,
    });
    expect((await document(id))!.deletedAt).toEqual(deletedAt);
    await expect(queuedKeys()).resolves.toEqual([]);
  });

  it("(5) respects the configured margin", async () => {
    // 20 min old: stale with a 10 min margin (5 + 10 < 20), fresh with 1 h.
    const doc = await addDocument({ ageMs: 20 * MINUTE });
    const inv = await addInvoice({ ageMs: 20 * MINUTE });

    await expect(
      cleanupPendingUploads({ marginSeconds: 3600 }),
    ).resolves.toEqual({ documents: 0, invoices: 0 });

    await expect(
      cleanupPendingUploads({ marginSeconds: 600 }),
    ).resolves.toEqual({ documents: 1, invoices: 1 });

    expect((await document(doc.id))!.deletedAt).toBeInstanceOf(Date);
    await expect(invoice(inv.id)).resolves.toBeUndefined();
    await expect(queuedKeys()).resolves.toEqual(
      [doc.documentKey, inv.fileKey].sort(),
    );
  });

  it("drains more than one batch in a single run", async () => {
    const docs = await Promise.all(
      Array.from({ length: 120 }, () => addDocument({ ageMs: 2 * HOUR })),
    );

    await expect(cleanupPendingUploads()).resolves.toEqual({
      documents: 120,
      invoices: 0,
    });
    await expect(queuedKeys()).resolves.toHaveLength(docs.length);
  });
});

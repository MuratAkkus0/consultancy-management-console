// Integration test for the demo seed (AKK-457) against a real Postgres.
// Skipped unless TEST_DATABASE_URL is set (CI's db-integration job sets it).
// It migrates and TRUNCATES that database, so it refuses anything that is
// not on localhost.
import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type * as DbModule from "../../src/db/index.js";
import type * as SeedModule from "./seed.js";
import type * as MailerModule from "../../src/lib/email/mailer.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;

const isLocal = (url: string) =>
  ["localhost", "127.0.0.1", "::1", "[::1]"].includes(new URL(url).hostname);

// Test-only throwaway value for a throwaway database.
const PASSWORD = "demo-seed-spec-pw";
const NOW = new Date("2026-12-04T10:00:00Z");

describe.skipIf(!TEST_DATABASE_URL)("demo seed (Postgres)", () => {
  let db: typeof DbModule.db;
  let schema: typeof DbModule;
  let seed: typeof SeedModule;

  const sendMail = vi.fn();
  const realAdminId = randomUUID();
  const realStudentId = randomUUID();

  const snapshotRealRows = async () =>
    await db.execute(
      sql`SELECT u.*, (SELECT count(*) FROM payments p WHERE p.student_id = u.id) AS payments
          FROM users u WHERE u.id IN (${realAdminId}, ${realStudentId}) ORDER BY u.id`,
    );

  beforeAll(async () => {
    if (!isLocal(TEST_DATABASE_URL!)) {
      throw new Error("TEST_DATABASE_URL must point at localhost");
    }
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    vi.resetModules();
    // Demo addresses are fake: the seed must never try to mail them.
    vi.doMock("../../src/lib/email/mailer.js", async (importOriginal) => ({
      ...(await importOriginal<typeof MailerModule>()),
      sendMail,
    }));

    schema = await import("../../src/db/index.js");
    db = schema.db;
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    await migrate(db, { migrationsFolder: "./src/db/migrations" });
    seed = await import("./seed.js");

    await db.execute(
      sql`TRUNCATE users, courses, countries, document_types, languages, s3_deletion_queues CASCADE`,
    );

    // "Real" data that must survive every step untouched.
    await db.insert(schema.users).values([
      {
        id: realAdminId,
        name: "Real Admin",
        firstName: "Real",
        lastName: "Admin",
        email: "real.admin@example.com",
        role: "admin",
      },
      {
        id: realStudentId,
        name: "Real Student",
        firstName: "Real",
        lastName: "Student",
        email: "real.student@example.com",
        role: "student",
      },
    ]);
    await db.insert(schema.paymentsTable).values({
      studentId: realStudentId,
      amount: "100.00",
      recordedById: realAdminId,
      note: "real payment",
    });
  }, 60_000);

  afterAll(async () => {
    await schema?.closeDb();
  });

  it("rejects a short password before touching the database", async () => {
    await expect(
      seed.seedDemo({ password: "short", now: NOW }),
    ).rejects.toThrow(/at least 8/);
    expect(await seed.findDemoUserIds()).toHaveLength(0);
  });

  it("seeds consultants, students and every relation with intact integrity", async () => {
    const before = await snapshotRealRows();
    const counts = await seed.seedDemo({ password: PASSWORD, now: NOW });

    expect(counts.users).toEqual({ inserted: 35, skipped: 0 });
    expect(counts.consultant_assignments?.inserted).toBe(30);

    const demo = await seed.demoCounts();
    expect(demo).toMatchObject({
      "users (consultant)": 5,
      "users (student)": 30,
      "accounts (credential)": 35,
      consultant_profiles: 5,
      student_profiles: 30,
      consultant_assignments: 30,
      courses: 6,
      conversations: 30,
      documents: 0,
    });
    for (const table of [
      "student_courses",
      "applications",
      "appointments",
      "messages",
      "payments",
      "student_required_documents",
    ]) {
      expect(demo[table]).toBeGreaterThan(0);
    }

    const { problems, fkResults } = await seed.checkIntegrity();
    expect(problems).toEqual([]);
    expect(fkResults.length).toBeGreaterThan(30);

    expect((await snapshotRealRows()).rows).toEqual(before.rows);
    expect(sendMail).not.toHaveBeenCalled();
  }, 120_000);

  it("creates users that can sign in, without sending any e-mail", async () => {
    const { auth } = await import("../../src/lib/auth.js");
    const ok = await auth.api.signInEmail({
      body: { email: seed.demoEmail("priya.raman"), password: PASSWORD },
    });
    expect(ok.user.email).toBe(seed.demoEmail("priya.raman"));
    await expect(
      auth.api.signInEmail({
        body: {
          email: seed.demoEmail("priya.raman"),
          password: "wrong-password",
        },
      }),
    ).rejects.toThrow();
    const [user] = await db
      .select({
        emailVerified: schema.users.emailVerified,
        role: schema.users.role,
      })
      .from(schema.users)
      .where(eq(schema.users.email, seed.demoEmail("lena.hartmann")));
    expect(user).toEqual({ emailVerified: true, role: "consultant" });
    expect(sendMail).not.toHaveBeenCalled();
  }, 60_000);

  it("is idempotent: a second run inserts nothing", async () => {
    const before = await seed.demoCounts();
    const counts = await seed.seedDemo({
      password: PASSWORD,
      now: new Date(NOW.getTime() + 3 * 86_400_000),
    });
    for (const [table, c] of Object.entries(counts)) {
      expect({ table, inserted: c.inserted }).toEqual({ table, inserted: 0 });
    }
    expect(await seed.demoCounts()).toEqual(before);
  }, 120_000);

  it("refuses to remove anything while a real row references a demo user", async () => {
    const [consultant] = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, seed.demoEmail("jonas.becker")));
    const [link] = await db
      .insert(schema.consultantAssignmentsTable)
      .values({ consultantId: consultant!.id, studentId: realStudentId })
      .returning({ id: schema.consultantAssignmentsTable.id });

    const before = await seed.demoCounts();
    const result = await seed.removeDemo();
    expect(result.blocked).toEqual([
      expect.objectContaining({ table: "consultant_assignments", count: 1 }),
    ]);
    expect(await seed.demoCounts()).toEqual(before);

    await db
      .delete(schema.consultantAssignmentsTable)
      .where(eq(schema.consultantAssignmentsTable.id, link!.id));
  }, 60_000);

  it("dry run reports without deleting", async () => {
    const before = await seed.demoCounts();
    const result = await seed.removeDemo({ dryRun: true });
    expect(result.demoUsers).toBe(35);
    expect(result.deleted).toEqual(before);
    expect(await seed.demoCounts()).toEqual(before);
  }, 60_000);

  it("removes only demo rows, queues uploaded files for S3 deletion and keeps real rows", async () => {
    const before = await snapshotRealRows();
    // A file a demo student uploaded during a demo.
    const [student] = await db
      .select({ id: schema.users.id })
      .from(schema.users)
      .where(eq(schema.users.email, seed.demoEmail("thu.nguyen")));
    const [docType] = await db
      .select({ id: schema.documentTypesTable.id })
      .from(schema.documentTypesTable)
      .limit(1);
    await db.insert(schema.documentsTable).values({
      studentId: student!.id,
      uploadedById: student!.id,
      documentTypeId: docType!.id,
      status: "uploaded",
      documentName: "passport.pdf",
      documentKey: "students/demo/passport.pdf",
      mimeType: "application/pdf",
      sizeBytes: 1234,
    });

    const result = await seed.removeDemo();
    expect(result.blocked).toEqual([]);
    expect(result.deleted.users).toBe(35);
    expect(result.s3KeysQueued).toBe(1);

    const after = await seed.demoCounts();
    expect(Object.values(after).every((n) => n === 0)).toBe(true);
    expect((await snapshotRealRows()).rows).toEqual(before.rows);
    const queued = await db
      .select({ key: schema.s3DeletionQueuesTable.objectKey })
      .from(schema.s3DeletionQueuesTable);
    expect(queued).toEqual([{ key: "students/demo/passport.pdf" }]);

    // Nothing dangles after removal, and a second removal is a no-op.
    expect((await seed.checkIntegrity()).problems).toEqual([]);
    expect((await seed.removeDemo()).demoUsers).toBe(0);
  }, 60_000);
});

describe("demo seed production guard", () => {
  it("requires DEMO_SEED_ALLOW_PRODUCTION=true when NODE_ENV=production", async () => {
    const { assertRunAllowed } = await import("./guard.js");
    expect(() => assertRunAllowed({ NODE_ENV: "production" })).toThrow(
      /DEMO_SEED_ALLOW_PRODUCTION/,
    );
    expect(() =>
      assertRunAllowed({
        NODE_ENV: "production",
        DEMO_SEED_ALLOW_PRODUCTION: "true",
      }),
    ).not.toThrow();
    expect(() => assertRunAllowed({ NODE_ENV: "development" })).not.toThrow();
  });
});

// Integration test against a real Postgres (AKK-813). Skipped unless
// TEST_DATABASE_URL is set (CI's db-integration job sets it); it migrates and
// TRUNCATES that database, so it refuses anything that is not on localhost.
// Synthetic data only. S3 is never touched; the ledger is a temp file.
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq, inArray, sql } from "drizzle-orm";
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
import type * as LedgerModule from "../../lib/erasure-ledger.js";
import type * as ReplayModule from "../../lib/erasure-replay.js";
import type * as ServiceModule from "./retention.service.js";
import type { studentsService as StudentsService } from "../students/students.service.js";

const TEST_DATABASE_URL = process.env.TEST_DATABASE_URL;
const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-06-01T10:00:00.000Z");
const daysAgo = (n: number) => new Date(NOW.getTime() - n * DAY);
const FIRM = "firm-bucket";

describe.skipIf(!TEST_DATABASE_URL)("retention purge (Postgres)", () => {
  let schema: typeof DbModule;
  let db: typeof DbModule.db;
  let ledger: typeof LedgerModule;
  let replay: typeof ReplayModule;
  let svc: typeof ServiceModule;
  let students: typeof StudentsService;
  let dir: string;
  let ledgerPath: string;
  let consultantId: string;
  let adminId: string;
  let docTypeId: string;
  let storageState = "ok";

  // `retire` backdates the first-run mark so the 7-day dry-run is over.
  const settle = async (opts: { docs?: number; account?: number } = {}) => {
    await svc.getSettings();
    await db.update(schema.retentionSettingsTable).set({
      documentsAfterCaseClosedDays: opts.docs ?? 90,
      accountDataAfterCaseClosedDays: opts.account ?? 180,
      firstRunAt: daysAgo(30),
    });
  };

  const createStudent = async (
    n: number,
    profile: Partial<typeof schema.studentProfilesTable.$inferInsert> = {},
    bucket: string | null = null,
  ) => {
    const id = randomUUID();
    await db.insert(schema.users).values({
      id,
      name: `Synthetic Student ${n}`,
      firstName: "Synthetic",
      lastName: `Student${n}`,
      email: `synthetic-${n}-${id}@example.test`,
      phone: "+490000000",
      birthDate: new Date("2000-01-01"),
      birthPlace: "Synthetic City",
      gender: "female",
      timezone: "Europe/Istanbul",
      role: "student",
    });
    await db.insert(schema.studentProfilesTable).values({
      userId: id,
      passportNumber: `P${n}000000`,
      visaRejectionReason: "synthetic reason",
      additionalInfo: "synthetic info",
      ...profile,
    });
    await db.insert(schema.documentsTable).values(
      [0, 1].map((i) => ({
        studentId: id,
        uploadedById: id,
        documentTypeId: docTypeId,
        documentName: `file-${i}.pdf`,
        documentKey: `private/students/${id}/documents/f${i}.pdf`,
        bucket,
        mimeType: "application/pdf",
        sizeBytes: 1024,
      })),
    );
    const [a, b] = [id, consultantId].sort() as [string, string];
    const [conv] = await db
      .insert(schema.conversationsTable)
      .values({ userAId: a, userBId: b })
      .returning();
    await db.insert(schema.messagesTable).values({
      conversationId: conv!.id,
      senderId: id,
      body: "synthetic message",
    });
    await db.insert(schema.applicationsTable).values({
      studentId: id,
      consultantId,
      title: "synthetic application",
      consultantNotes: "synthetic note",
    });
    await db.insert(schema.appointmentsTable).values({
      studentId: id,
      consultantId,
      title: "synthetic appointment",
      appointmentType: "online",
      scheduledAt: new Date(daysAgo(400).getTime() + n * 3_600_000),
    });
    await db.insert(schema.consultantAssignmentsTable).values({
      studentId: id,
      consultantId,
      adminNotes: "synthetic admin note",
    });
    await db.insert(schema.studentRequiredDocumentsTable).values({
      studentId: id,
      documentTypeId: docTypeId,
      note: "synthetic",
    });
    const [course] = await db
      .insert(schema.coursesTable)
      .values({ courseName: `course-${n}` })
      .returning();
    await db
      .insert(schema.studentCoursesTable)
      .values({ studentId: id, courseId: course!.id });
    await db.insert(schema.paymentsTable).values({
      studentId: id,
      amount: "100.00",
      note: "synthetic payment note with personal text",
      recordedById: adminId,
    });
    return id;
  };

  const countFor = async (id: string) => {
    const one = async (table: string, col: string) =>
      Number(
        (
          (await db.execute(
            sql.raw(
              `select count(*)::int as n from ${table} where ${col} = '${id}'`,
            ),
          )) as unknown as { rows: { n: number }[] }
        ).rows[0]!.n,
      );
    return {
      documents: await one("documents", "student_id"),
      profile: await one("student_profiles", "user_id"),
      applications: await one("applications", "student_id"),
      appointments: await one("appointments", "student_id"),
      assignments: await one("consultant_assignments", "student_id"),
      required: await one("student_required_documents", "student_id"),
      courses: await one("student_courses", "student_id"),
      messages: await one("messages", "sender_id"),
      conversations:
        (await one("conversations", "user_a_id")) +
        (await one("conversations", "user_b_id")),
      payments: await one("payments", "student_id"),
    };
  };
  const closeAt = (id: string, days: number) =>
    db
      .update(schema.studentProfilesTable)
      .set({ caseClosedAt: daysAgo(days), caseClosedBy: consultantId })
      .where(eq(schema.studentProfilesTable.userId, id));
  const userStatus = async (id: string) =>
    (await db.select().from(schema.users).where(eq(schema.users.id, id)))[0]!
      .status;
  const queue = async () =>
    await db.select().from(schema.s3DeletionQueuesTable);

  beforeAll(async () => {
    if (
      !["localhost", "127.0.0.1"].includes(new URL(TEST_DATABASE_URL!).hostname)
    ) {
      throw new Error("TEST_DATABASE_URL must point at localhost");
    }
    dir = await mkdtemp(join(tmpdir(), "retention-db-"));
    ledgerPath = join(dir, "state", "erasure-ledger.jsonl");
    process.env.DATABASE_URL = TEST_DATABASE_URL;
    process.env.ERASURE_LEDGER_PATH = ledgerPath;
    vi.resetModules();
    vi.doMock("../../lib/storage.js", () => ({
      URL_TTL_SECONDS: 120,
      // The purge never talks to storage; a revoked state must not stop it.
      storageHealth: { state: () => storageState },
      storage: {
        deleteObject: () => {
          throw new Error("the purge must not call S3 directly");
        },
        documentsBucket: () => null,
        assertAvailable: () => undefined,
      },
    }));

    schema = await import("../../db/index.js");
    db = schema.db;
    const { migrate } = await import("drizzle-orm/node-postgres/migrator");
    await migrate(db, { migrationsFolder: "./src/db/migrations" });
    ledger = await import("../../lib/erasure-ledger.js");
    replay = await import("../../lib/erasure-replay.js");
    svc = await import("./retention.service.js");
    students = (await import("../students/students.service.js"))
      .studentsService;
  }, 60_000);

  afterAll(async () => {
    await schema?.closeDb();
    delete process.env.ERASURE_LEDGER_PATH;
    vi.doUnmock("../../lib/storage.js");
    await rm(dir, { recursive: true, force: true });
  });

  beforeEach(async () => {
    storageState = "ok";
    await db.execute(
      sql`TRUNCATE s3_deletion_queues, documents, document_types, student_profiles, user_consents, retention_settings, retention_events, passport_number_reveals, payments, courses, users CASCADE`,
    );
    await rm(join(dir, "state"), { recursive: true, force: true });
    await ledger.ensureLedger(ledgerPath);
    consultantId = randomUUID();
    adminId = randomUUID();
    for (const [id, role] of [
      [consultantId, "consultant"],
      [adminId, "admin"],
    ] as const) {
      await db.insert(schema.users).values({
        id,
        name: role,
        firstName: role,
        lastName: "Synthetic",
        email: `${role}-${id}@example.test`,
        role,
      });
    }
    const [docType] = await db
      .insert(schema.documentTypesTable)
      .values({ code: "passport", name: "Passport" })
      .returning();
    docTypeId = docType!.id;
  });

  it("defaults: 90 days documents, 180 days account data", async () => {
    const s = await svc.getSettings();
    expect(s.documentsAfterCaseClosedDays).toBe(90);
    expect(s.accountDataAfterCaseClosedDays).toBe(180);
    expect(s.inactivityMonths).toBe(24);
  });

  it("never purges a student without case_closed_at", async () => {
    await settle();
    const s = await createStudent(1);
    const result = await svc.runRetentionPurge({ now: NOW });
    expect(result.accounts.due).toBe(0);
    expect(result.documents.due).toBe(0);
    expect((await countFor(s)).documents).toBe(2);
    expect(await userStatus(s)).toBe("active");
  });

  it("a legal hold wins over a closed, overdue case; lifting it purges", async () => {
    await settle();
    const s = await createStudent(1);
    await closeAt(s, 400);
    await db
      .update(schema.studentProfilesTable)
      .set({ retentionHoldUntil: new Date(NOW.getTime() + DAY) })
      .where(eq(schema.studentProfilesTable.userId, s));
    await svc.runRetentionPurge({ now: NOW });
    expect((await countFor(s)).documents).toBe(2);
    expect(await userStatus(s)).toBe("active");

    await students.setRetentionHold({ id: adminId, role: "admin" }, s, null);
    await svc.runRetentionPurge({ now: NOW });
    expect(await userStatus(s)).toBe("deleted");
  });

  it("reopening before the purge cancels it", async () => {
    await settle();
    const s = await createStudent(1);
    await closeAt(s, 100); // documents due (90), account not (180)
    await students.reopenCase({ id: consultantId, role: "consultant" }, s);
    const result = await svc.runRetentionPurge({ now: NOW });
    expect(result.documents.due).toBe(0);
    expect((await countFor(s)).documents).toBe(2);
  });

  it("documents past the period: rows gone, keys queued with the row's bucket, account stays, no reopen", async () => {
    await settle();
    const own = await createStudent(1);
    const firm = await createStudent(2, {}, FIRM);
    await closeAt(own, 100);
    await closeAt(firm, 100);
    const result = await svc.runRetentionPurge({ now: NOW });
    expect(result.documents).toMatchObject({
      due: 2,
      purged: 2,
      s3KeysQueued: 4,
    });
    expect((await countFor(own)).documents).toBe(0);
    expect(await userStatus(own)).toBe("active");
    const q = await queue();
    expect(q).toHaveLength(4);
    expect(q.filter((r) => r.bucket === FIRM)).toHaveLength(2);
    expect(q.filter((r) => r.bucket === null)).toHaveLength(2);
    await expect(
      students.reopenCase({ id: consultantId, role: "consultant" }, own),
    ).rejects.toMatchObject({ status: 409 });
    const lines = await ledger.readLedger(ledgerPath);
    expect(lines.map((l) => l.action)).toEqual([
      "purge_documents",
      "purge_documents",
    ]);
  });

  it("with storage revoked the purge still completes: deletions wait in the queue", async () => {
    storageState = "revoked";
    await settle();
    const s = await createStudent(1, {}, FIRM);
    await closeAt(s, 100);
    const result = await svc.runRetentionPurge({ now: NOW });
    expect(result.documents.purged).toBe(1);
    expect((await queue()).map((r) => r.bucket)).toEqual([FIRM, FIRM]);
  });

  it("account data past the period: nothing of the student remains except payments without free text", async () => {
    await settle();
    const s = await createStudent(1);
    const other = await createStudent(2);
    await closeAt(s, 200);
    await closeAt(other, 10);
    const result = await svc.runRetentionPurge({ now: NOW });
    expect(result.accounts.purged).toBe(1);

    expect(await countFor(s)).toEqual({
      documents: 0,
      profile: 0,
      applications: 0,
      appointments: 0,
      assignments: 0,
      required: 0,
      courses: 0,
      messages: 0,
      conversations: 0,
      payments: 1,
    });
    expect(await userStatus(s)).toBe("deleted");
    const [payment] = await db
      .select()
      .from(schema.paymentsTable)
      .where(eq(schema.paymentsTable.studentId, s));
    expect(payment!.note).toBeNull();
    expect(payment!.amount).toBe("100.00");
    // The other student is untouched.
    expect((await countFor(other)).applications).toBe(1);
    expect(await queue()).toHaveLength(2);
    expect((await ledger.readLedger(ledgerPath)).map((l) => l.action)).toEqual([
      "anonymize",
    ]);
  });

  it("an explicit --dry-run changes nothing; the first run on an installation only reports", async () => {
    const s = await createStudent(1);
    await closeAt(s, 400);

    // Explicit dry run: no settings row mark, no event, no purge.
    await svc.getSettings();
    const dry = await svc.runRetentionPurge({ now: NOW, dryRun: true });
    expect(dry).toMatchObject({
      dryRun: true,
      accounts: { due: 1, purged: 0 },
    });
    expect((await svc.getSettings()).firstRunAt).toBeNull();
    expect(await db.select().from(schema.retentionEventsTable)).toHaveLength(0);
    expect((await countFor(s)).documents).toBe(2);

    // First real run: 7-day dry-run, reported as an event.
    const first = await svc.runRetentionPurge({ now: NOW });
    expect(first).toMatchObject({ firstRunDryRun: true, dryRun: true });
    expect((await countFor(s)).documents).toBe(2);
    const runs = await svc.listRecentRuns();
    expect(runs).toHaveLength(1);
    expect(JSON.stringify(runs)).not.toContain(s);

    // After 7 days it purges.
    const later = await svc.runRetentionPurge({
      now: new Date(NOW.getTime() + 8 * DAY),
    });
    expect(later).toMatchObject({ dryRun: false, accounts: { purged: 1 } });
    expect(await userStatus(s)).toBe("deleted");
  });

  it("is safe to run twice", async () => {
    await settle();
    const s = await createStudent(1);
    const t = await createStudent(2);
    await closeAt(s, 200);
    await closeAt(t, 100);
    await svc.runRetentionPurge({ now: NOW });
    const queued = (await queue()).length;
    const lines = (await ledger.readLedger(ledgerPath)).length;
    const second = await svc.runRetentionPurge({ now: NOW });
    expect(second.accounts.purged + second.documents.purged).toBe(0);
    expect((await queue()).length).toBe(queued);
    expect((await ledger.readLedger(ledgerPath)).length).toBe(lines);
  });

  it("a switched-off period purges nothing", async () => {
    await settle();
    await svc.updateSettings(
      adminId,
      {
        documentsAfterCaseClosedDays: null,
        accountDataAfterCaseClosedDays: null,
      },
      true,
    );
    const s = await createStudent(1);
    await closeAt(s, 4000);
    const result = await svc.runRetentionPurge({ now: NOW });
    expect(result.accounts.purged + result.documents.purged).toBe(0);
    expect((await countFor(s)).documents).toBe(2);
  });

  it("disabling needs confirmation and every change is logged without values of students", async () => {
    await expect(
      svc.updateSettings(
        adminId,
        { documentsAfterCaseClosedDays: null },
        false,
      ),
    ).rejects.toMatchObject({ status: 409 });
    await svc.updateSettings(
      adminId,
      { documentsAfterCaseClosedDays: 60 },
      false,
    );
    await svc.updateSettings(
      adminId,
      { documentsAfterCaseClosedDays: null },
      true,
    );
    const events = await db.select().from(schema.retentionEventsTable);
    expect(events.map((e) => e.kind)).toEqual([
      "settings_changed",
      "settings_changed",
    ]);
    expect(events[1]!.payload).toMatchObject({
      disabled: ["documentsAfterCaseClosedDays"],
    });
  });

  it("erasure leaves no personal column of the users row; replay gives the same", async () => {
    await settle();
    const s = await createStudent(1);
    await closeAt(s, 200);
    const row = async () =>
      (await db.select().from(schema.users).where(eq(schema.users.id, s)))[0]!;
    const original = await row();
    await svc.runRetentionPurge({ now: NOW });
    const erased = await row();
    expect(erased).toMatchObject({
      name: "Deleted User",
      firstName: "Deleted",
      lastName: "User",
      email: `deleted+${s}@deleted.invalid`,
      phone: null,
      image: null,
      birthDate: null,
      birthPlace: null,
      gender: null,
      timezone: null,
      status: "deleted",
    });
    for (const k of ["birthPlace", "gender", "timezone", "phone"] as const) {
      expect(erased[k]).not.toBe(original[k]);
    }

    // Restore the original row, replay the ledger: same result.
    await db.update(schema.users).set(original).where(eq(schema.users.id, s));
    const entries = await ledger.readLedger(ledgerPath);
    await replay.replayErasures(entries, { apply: true });
    // updated_at moves with every write; everything else must match.
    expect({ ...(await row()), updatedAt: null }).toEqual({
      ...erased,
      updatedAt: null,
    });
  });

  it("an auto-closed case with later student activity is not purged and leaves the upcoming list; a manual close is unchanged", async () => {
    await settle();
    const auto = await createStudent(1);
    const autoQuiet = await createStudent(2);
    const manual = await createStudent(3);
    for (const id of [auto, autoQuiet, manual]) {
      await db.execute(
        sql`update users set created_at = '2020-01-01' where id = ${id}`,
      );
    }
    // No old activity for anyone; only `auto` and `manual` act after the close.
    await db.delete(schema.documentsTable);
    await db.delete(schema.paymentsTable);
    await db.delete(schema.appointmentsTable);
    await db.delete(schema.messagesTable);
    await closeAt(auto, 200);
    await closeAt(autoQuiet, 200);
    await closeAt(manual, 200);
    await db
      .update(schema.studentProfilesTable)
      .set({ caseClosedBy: null })
      .where(inArray(schema.studentProfilesTable.userId, [auto, autoQuiet]));
    const conv = (await db.select().from(schema.conversationsTable))[0]!;
    for (const id of [auto, manual]) {
      await db.insert(schema.messagesTable).values({
        conversationId: conv.id,
        senderId: id,
        body: "hello again",
        createdAt: daysAgo(5),
      });
    }

    const upcoming = await svc.listUpcoming(NOW);
    expect(upcoming.map((u) => u.studentId).sort()).toEqual(
      [autoQuiet, manual].sort(),
    );

    const result = await svc.runRetentionPurge({ now: NOW });
    expect(result.accounts.purged).toBe(2);
    expect(await userStatus(auto)).toBe("active");
    expect(await userStatus(autoQuiet)).toBe("deleted");
    expect(await userStatus(manual)).toBe("deleted");
    const [p] = await db
      .select()
      .from(schema.studentProfilesTable)
      .where(eq(schema.studentProfilesTable.userId, auto));
    expect(p!.caseClosedAt).toBeNull();
  });

  it("lists students purged in the next 14 days, hold pushes the date", async () => {
    await settle();
    const soon = await createStudent(1);
    const far = await createStudent(2);
    const held = await createStudent(3);
    await closeAt(soon, 85); // documents due in 5 days
    await closeAt(far, 10);
    await closeAt(held, 85);
    await db
      .update(schema.studentProfilesTable)
      .set({ retentionHoldUntil: new Date(NOW.getTime() + 60 * DAY) })
      .where(eq(schema.studentProfilesTable.userId, held));
    const upcoming = await svc.listUpcoming(NOW);
    expect(upcoming.map((u) => u.studentId)).toEqual([soon]);
    expect(upcoming[0]!.documentsPurgeAt!.getTime()).toBe(
      daysAgo(85).getTime() + 90 * DAY,
    );
  });

  describe("inactivity rule", () => {
    const make = async () => {
      await settle();
      const s = await createStudent(1);
      // Old account, no other sign of life.
      await db.execute(
        sql`update users set created_at = '2020-01-01' where id = ${s}`,
      );
      await db.delete(schema.documentsTable);
      await db.delete(schema.messagesTable);
      await db.delete(schema.paymentsTable);
      await db.delete(schema.appointmentsTable);
      return s;
    };
    const profile = async (id: string) =>
      (
        await db
          .select()
          .from(schema.studentProfilesTable)
          .where(eq(schema.studentProfilesTable.userId, id))
      )[0]!;

    it("notifies, then auto-closes after 30 days without reply", async () => {
      const s = await make();
      const first = await svc.runRetentionPurge({ now: NOW });
      expect(first.inactivity).toMatchObject({ notified: 1 });
      expect((await profile(s)).inactivityNotifiedAt).not.toBeNull();
      expect((await profile(s)).caseClosedAt).toBeNull();

      const later = new Date(NOW.getTime() + 31 * DAY);
      const second = await svc.runRetentionPurge({ now: later });
      expect(second.inactivity).toMatchObject({ autoClosed: 1 });
      const p = await profile(s);
      expect(p.caseClosedAt?.getTime()).toBe(later.getTime());
      expect(p.caseClosedBy).toBeNull();
    });

    it("keep-open and later activity stop it", async () => {
      const s = await make();
      await svc.runRetentionPurge({ now: NOW });
      await students.keepCaseOpen({ id: consultantId, role: "consultant" }, s);
      const p1 = await profile(s);
      expect(p1.inactivityNotifiedAt).toBeNull();
      const later = new Date(Date.now() + 31 * DAY);
      // keptOpenAt is "now" in real time, so the rule sees activity.
      const r = await svc.runRetentionPurge({
        now: new Date(Date.now() + DAY),
      });
      expect(r.inactivity).toMatchObject({ notified: 0, autoClosed: 0 });
      expect(later.getTime()).toBeGreaterThan(Date.now());
    });

    it("a student who acts after the notice is reset, not closed", async () => {
      const s = await make();
      await svc.runRetentionPurge({ now: NOW });
      await db.insert(schema.messagesTable).values({
        conversationId: (await db.select().from(schema.conversationsTable))[0]!
          .id,
        senderId: s,
        body: "hello",
        createdAt: new Date(NOW.getTime() + 2 * DAY),
      });
      const r = await svc.runRetentionPurge({
        now: new Date(NOW.getTime() + 31 * DAY),
      });
      expect(r.inactivity).toMatchObject({ reset: 1, autoClosed: 0 });
      expect((await profile(s)).caseClosedAt).toBeNull();
    });

    it("dry run counts and changes nothing", async () => {
      const s = await make();
      const r = await svc.runRetentionPurge({ now: NOW, dryRun: true });
      expect(r.inactivity.notified).toBe(1);
      expect((await profile(s)).inactivityNotifiedAt).toBeNull();
    });
  });

  it("ledger replay: restoring an older database and replaying re-applies both purges", async () => {
    await settle();
    const docsOnly = await createStudent(1);
    const full = await createStudent(2);
    const ids = [docsOnly, full];
    await closeAt(docsOnly, 100);
    await closeAt(full, 200);

    // The dump: rows of both students before the purge.
    const dump = {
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
    };

    await svc.runRetentionPurge({ now: NOW });
    expect(await userStatus(full)).toBe("deleted");
    expect((await countFor(docsOnly)).documents).toBe(0);

    // pg_restore of the older dump: the purged rows come back.
    await db
      .delete(schema.documentsTable)
      .where(inArray(schema.documentsTable.studentId, ids));
    await db
      .delete(schema.studentProfilesTable)
      .where(inArray(schema.studentProfilesTable.userId, ids));
    await db.execute(sql`TRUNCATE s3_deletion_queues`);
    // Payments keep pointing at the user rows, so they are written back in
    // place, which is what the older dump holds.
    for (const row of dump.users) {
      await db.update(schema.users).set(row).where(eq(schema.users.id, row.id));
    }
    await db.insert(schema.studentProfilesTable).values(dump.profiles);
    await db.insert(schema.documentsTable).values(dump.documents);
    expect((await countFor(docsOnly)).documents).toBe(2);
    expect(await userStatus(full)).toBe("active");

    const entries = await ledger.readLedger(ledgerPath);
    const result = await replay.replayErasures(entries, { apply: true });
    expect(result).toMatchObject({ applied: 1, documentPurgesApplied: 1 });
    expect((await countFor(docsOnly)).documents).toBe(0);
    expect(await userStatus(docsOnly)).toBe("active");
    expect(await userStatus(full)).toBe("deleted");
    expect((await queue()).length).toBe(4);

    // Replaying again is a no-op.
    const again = await replay.replayErasures(entries, { apply: true });
    expect(again.applied).toBe(0);
  });

  it("prunes audit rows older than 12 months in a real run", async () => {
    await settle();
    await db.insert(schema.passportNumberRevealsTable).values([
      {
        actorId: randomUUID(),
        actorRole: "consultant",
        subjectId: randomUUID(),
        createdAt: daysAgo(400),
      },
      {
        actorId: randomUUID(),
        actorRole: "consultant",
        subjectId: randomUUID(),
        createdAt: daysAgo(10),
      },
    ]);
    const r = await svc.runRetentionPurge({ now: NOW });
    expect(r.pruned.reveals).toBe(1);
    expect(
      await db.select().from(schema.passportNumberRevealsTable),
    ).toHaveLength(1);
  });
});

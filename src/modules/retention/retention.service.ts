// Retention (AKK-813, design-b B1-B3 + design-addendum-aegis B3).
// Settings per installation, the daily purge, the inactivity rule and the
// advance notice. Logs and events carry counts and ids only, never content.
import {
  and,
  count,
  desc,
  eq,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  or,
  sql,
} from "drizzle-orm";
import createHttpError from "http-errors";
import {
  consultantAssignmentsTable,
  db,
  passportNumberRevealsTable,
  retentionEventsTable,
  retentionSettingsTable,
  studentProfilesTable,
  users,
} from "../../db/index.js";
import { config } from "../../config/index.js";
import { appendErasure } from "../../lib/erasure-ledger.js";
import { logger } from "../../lib/logger.js";
import { sendPushToUser } from "../../lib/push.js";
import {
  anonymizeUserInTx,
  purgeStudentDocumentsInTx,
} from "../../lib/service-helpers.js";

const log = logger.child({ module: "retention" });

const DAY_MS = 24 * 60 * 60 * 1000;
export const FIRST_RUN_DRY_DAYS = 7;
export const NOTICE_DAYS = 14;
export const INACTIVITY_REPLY_DAYS = 30;
export const AUDIT_RETENTION_MONTHS = 12;
const DEFAULT_BATCH = 200;

export type RetentionSettings = typeof retentionSettingsTable.$inferSelect;

export interface SettingsPatch {
  documentsAfterCaseClosedDays?: number | null | undefined;
  accountDataAfterCaseClosedDays?: number | null | undefined;
  inactivityMonths?: number | null | undefined;
}

const addDays = (d: Date, days: number) =>
  new Date(d.getTime() + days * DAY_MS);
const iso = (d: Date) => sql`${d.toISOString()}::timestamptz`;

// ---------------------------------------------------------------- settings

export const getSettings = async (): Promise<RetentionSettings> => {
  await db
    .insert(retentionSettingsTable)
    .values({
      id: true,
      documentsAfterCaseClosedDays: config.retention.defaults.documentsDays,
      accountDataAfterCaseClosedDays: config.retention.defaults.accountDataDays,
      inactivityMonths: config.retention.defaults.inactivityMonths,
    })
    .onConflictDoNothing();
  const [row] = await db.select().from(retentionSettingsTable).limit(1);
  return row!;
};

const SETTING_KEYS = [
  "documentsAfterCaseClosedDays",
  "accountDataAfterCaseClosedDays",
  "inactivityMonths",
] as const;

// Switching a purge off (null) is allowed only with an explicit confirmation,
// and every change is written to retention_events and the log.
export const updateSettings = async (
  actorId: string,
  patch: SettingsPatch,
  confirmDisable: boolean,
) => {
  const before = await getSettings();
  const changed = SETTING_KEYS.filter(
    (k) => patch[k] !== undefined && patch[k] !== before[k],
  );
  const disabling = changed.filter(
    (k) => patch[k] === null && before[k] !== null,
  );
  if (disabling.length && !confirmDisable) {
    throw createHttpError(
      409,
      "Switching off a retention period needs confirmDisable=true.",
    );
  }

  const set: Partial<typeof retentionSettingsTable.$inferInsert> = {};
  for (const k of changed) {
    set[k] = patch[k];
  }

  return db.transaction(async (tx) => {
    if (!changed.length) {
      return before;
    }
    const [after] = await tx
      .update(retentionSettingsTable)
      .set({ ...set, updatedBy: actorId, updatedAt: new Date() })
      .where(eq(retentionSettingsTable.id, true))
      .returning();
    await tx.insert(retentionEventsTable).values({
      kind: "settings_changed",
      actorId,
      payload: {
        changed,
        disabled: disabling,
        before: Object.fromEntries(changed.map((k) => [k, before[k]])),
        after: Object.fromEntries(changed.map((k) => [k, after![k]])),
      },
    });
    log.warn(
      { actorId, changed, disabled: disabling },
      "retention settings changed",
    );
    return after!;
  });
};

// -------------------------------------------------------------- due lookup

const sp = studentProfilesTable;

// Last sign of life of a student: account creation, session, a message they
// sent, a document they uploaded, an appointment or payment, or the
// consultant's "keep open". The timestamp columns without time zone hold UTC.
const lastActivity = sql`greatest(
  (${users.createdAt} at time zone 'UTC'),
  coalesce((select max(s.updated_at) at time zone 'UTC' from sessions s where s.user_id = ${users.id}), '-infinity'),
  coalesce((select max(m.created_at) from messages m where m.sender_id = ${users.id}), '-infinity'),
  coalesce((select max(d.created_at) from documents d where d.uploaded_by_id = ${users.id}), '-infinity'),
  coalesce((select max(a.scheduled_at) from appointments a where a.student_id = ${users.id} and a.scheduled_at <= now()), '-infinity'),
  coalesce((select max(p.created_at) from payments p where p.student_id = ${users.id}), '-infinity'),
  coalesce(${sp.keptOpenAt}, '-infinity')
)`;

// An inactivity auto-close (case_closed_by null) is void once the student
// shows life after it. A manual close by a consultant or admin is never void.
const activeSinceAutoClose = sql`(${sp.caseClosedBy} is null and ${lastActivity} > ${sp.caseClosedAt})`;

// Clears such closures, so the case is open again and the inactivity clock
// starts over. Returns the number of cases reopened.
const clearVoidAutoClosures = async (): Promise<number> => {
  const rows = await db
    .select({ userId: sp.userId })
    .from(sp)
    .innerJoin(users, eq(users.id, sp.userId))
    .where(and(isNotNull(sp.caseClosedAt), activeSinceAutoClose));
  let n = 0;
  for (const { userId } of rows) {
    const cleared = await db
      .update(sp)
      .set({ caseClosedAt: null, inactivityNotifiedAt: null })
      .where(
        and(
          eq(sp.userId, userId),
          isNotNull(sp.caseClosedAt),
          isNull(sp.caseClosedBy),
        ),
      )
      .returning({ userId: sp.userId });
    n += cleared.length;
  }
  return n;
};

// A student whose clock has run out for `days`, with no hold, still present.
// `documents` also needs the documents not purged yet.
const dueWhere = (kind: "documents" | "account", days: number, now: Date) =>
  and(
    eq(users.role, "student"),
    ne(users.status, "deleted"),
    isNotNull(sp.caseClosedAt),
    sql`not ${activeSinceAutoClose}`,
    sql`${sp.caseClosedAt} + make_interval(days => ${days}) <= ${iso(now)}`,
    or(isNull(sp.retentionHoldUntil), lte(sp.retentionHoldUntil, now)),
    kind === "documents" ? isNull(sp.documentsPurgedAt) : undefined,
  );

const countDue = async (
  kind: "documents" | "account",
  days: number,
  now: Date,
) => {
  const [row] = await db
    .select({ n: count() })
    .from(sp)
    .innerJoin(users, eq(users.id, sp.userId))
    .where(dueWhere(kind, days, now));
  return row?.n ?? 0;
};

const pickDue = async (
  kind: "documents" | "account",
  days: number,
  now: Date,
  limit: number,
) =>
  (
    await db
      .select({ userId: sp.userId })
      .from(sp)
      .innerJoin(users, eq(users.id, sp.userId))
      .where(dueWhere(kind, days, now))
      .orderBy(sp.caseClosedAt)
      .limit(limit)
  ).map((r) => r.userId);

// The student is re-checked under a row lock inside the transaction, so a
// reopen, a new hold or a second runner between the lookup and the purge
// cancels this one.
const lockStillDue = async (
  tx: Parameters<Parameters<typeof db.transaction>[0]>[0],
  userId: string,
  kind: "documents" | "account",
  days: number,
  now: Date,
) => {
  const rows = await tx
    .select({ userId: sp.userId })
    .from(sp)
    .innerJoin(users, eq(users.id, sp.userId))
    .where(and(eq(sp.userId, userId), dueWhere(kind, days, now)))
    .for("update", { of: sp });
  return rows.length > 0;
};

const purgeDocumentsOf = (userId: string, days: number, now: Date) =>
  db.transaction(async (tx) => {
    if (!(await lockStillDue(tx, userId, "documents", days, now))) {
      return undefined;
    }
    const { queuedKeys } = await purgeStudentDocumentsInTx(tx, userId);
    // Written before commit: no ledger line, no purge (fail closed).
    await appendErasure({
      userId,
      role: "student",
      action: "purge_documents",
    });
    return { queuedKeys };
  });

const purgeAccountOf = (userId: string, days: number, now: Date) =>
  db.transaction(async (tx) => {
    if (!(await lockStillDue(tx, userId, "account", days, now))) {
      return undefined;
    }
    const result = await anonymizeUserInTx(tx, userId, "student");
    if (!result) return undefined;
    await appendErasure({ userId, role: "student" });
    return { queuedKeys: result.queuedKeys };
  });

// ------------------------------------------------------- inactivity rule

export interface InactivityResult {
  notified: number;
  autoClosed: number;
  reset: number;
}

const notifyConsultant = async (studentId: string) => {
  const [assignment] = await db
    .select({ consultantId: consultantAssignmentsTable.consultantId })
    .from(consultantAssignmentsTable)
    .where(
      and(
        eq(consultantAssignmentsTable.studentId, studentId),
        isNull(consultantAssignmentsTable.deletedAt),
      ),
    )
    .limit(1);
  if (!assignment) return;
  try {
    // No name in the payload: it can show on a locked screen.
    await sendPushToUser(assignment.consultantId, {
      title: "Inactive student",
      body: "A student has been inactive for a long time. Keep the case open or it will be closed in 30 days.",
      url: "/dashboard",
      tag: "retention-inactivity",
    });
  } catch {
    // Push is best effort; the in-app notice lists the same students.
  }
};

export const runInactivityRule = async (
  settings: RetentionSettings,
  { now, dryRun }: { now: Date; dryRun: boolean },
): Promise<InactivityResult> => {
  const result: InactivityResult = { notified: 0, autoClosed: 0, reset: 0 };
  if (settings.inactivityMonths === null) return result;

  const threshold = new Date(now);
  threshold.setUTCMonth(threshold.getUTCMonth() - settings.inactivityMonths);

  const rows = await db
    .select({
      userId: sp.userId,
      notifiedAt: sp.inactivityNotifiedAt,
      lastActivity: sql<Date>`${lastActivity}`.mapWith(
        (v: string) => new Date(v),
      ),
    })
    .from(sp)
    .innerJoin(users, eq(users.id, sp.userId))
    .where(
      and(
        eq(users.role, "student"),
        eq(users.status, "active"),
        isNull(sp.caseClosedAt),
        or(
          isNotNull(sp.inactivityNotifiedAt),
          sql`${lastActivity} < ${iso(threshold)}`,
        ),
      ),
    );

  for (const row of rows) {
    if (row.notifiedAt === null) {
      result.notified++;
      if (!dryRun) {
        await db
          .update(sp)
          .set({ inactivityNotifiedAt: now })
          .where(and(eq(sp.userId, row.userId), isNull(sp.caseClosedAt)));
        await notifyConsultant(row.userId);
      }
    } else if (row.lastActivity.getTime() >= row.notifiedAt.getTime()) {
      result.reset++;
      if (!dryRun) {
        await db
          .update(sp)
          .set({ inactivityNotifiedAt: null })
          .where(eq(sp.userId, row.userId));
      }
    } else if (
      row.notifiedAt.getTime() <=
      now.getTime() - INACTIVITY_REPLY_DAYS * DAY_MS
    ) {
      result.autoClosed++;
      if (!dryRun) {
        await db
          .update(sp)
          .set({ caseClosedAt: now, caseClosedBy: null })
          .where(and(eq(sp.userId, row.userId), isNull(sp.caseClosedAt)));
      }
    }
  }
  return result;
};

// ------------------------------------------------------------------- run

export interface PurgeResult {
  dryRun: boolean;
  // The first 7 days on an installation only report.
  firstRunDryRun: boolean;
  accounts: { due: number; purged: number };
  documents: { due: number; purged: number; s3KeysQueued: number };
  inactivity: InactivityResult;
  pruned: { events: number; reveals: number };
}

export const runRetentionPurge = async ({
  dryRun = false,
  now = new Date(),
  batchSize = DEFAULT_BATCH,
  signal,
}: {
  dryRun?: boolean;
  now?: Date;
  batchSize?: number;
  signal?: AbortSignal;
} = {}): Promise<PurgeResult> => {
  let settings = await getSettings();

  // An explicit --dry-run changes nothing at all, not even the first-run mark.
  if (!dryRun && settings.firstRunAt === null) {
    const [marked] = await db
      .update(retentionSettingsTable)
      .set({ firstRunAt: now })
      .where(
        and(
          eq(retentionSettingsTable.id, true),
          isNull(retentionSettingsTable.firstRunAt),
        ),
      )
      .returning();
    settings = marked ?? (await getSettings());
  }
  const firstRunDryRun =
    !dryRun &&
    settings.firstRunAt !== null &&
    now.getTime() < addDays(settings.firstRunAt, FIRST_RUN_DRY_DAYS).getTime();
  const effectiveDry = dryRun || firstRunDryRun;

  const result: PurgeResult = {
    dryRun: effectiveDry,
    firstRunDryRun,
    accounts: { due: 0, purged: 0 },
    documents: { due: 0, purged: 0, s3KeysQueued: 0 },
    inactivity: { notified: 0, autoClosed: 0, reset: 0 },
    pruned: { events: 0, reveals: 0 },
  };

  // An auto-closed case with later student activity is reopened, not purged.
  if (!effectiveDry) await clearVoidAutoClosures();

  // Account erasure first: it also removes the documents.
  const accountDays = settings.accountDataAfterCaseClosedDays;
  if (accountDays !== null) {
    result.accounts.due = await countDue("account", accountDays, now);
    if (!effectiveDry) {
      for (const userId of await pickDue(
        "account",
        accountDays,
        now,
        batchSize,
      )) {
        if (signal?.aborted) break;
        if (await purgeAccountOf(userId, accountDays, now)) {
          result.accounts.purged++;
        }
      }
    }
  }

  const documentDays = settings.documentsAfterCaseClosedDays;
  if (documentDays !== null) {
    result.documents.due = await countDue("documents", documentDays, now);
    if (!effectiveDry) {
      for (const userId of await pickDue(
        "documents",
        documentDays,
        now,
        batchSize,
      )) {
        if (signal?.aborted) break;
        const purged = await purgeDocumentsOf(userId, documentDays, now);
        if (purged) {
          result.documents.purged++;
          result.documents.s3KeysQueued += purged.queuedKeys;
        }
      }
    }
  }

  if (!signal?.aborted) {
    result.inactivity = await runInactivityRule(settings, {
      now,
      dryRun: effectiveDry,
    });
  }

  if (!effectiveDry) {
    const cutoff = new Date(now);
    cutoff.setUTCMonth(cutoff.getUTCMonth() - AUDIT_RETENTION_MONTHS);
    result.pruned.events = (
      await db
        .delete(retentionEventsTable)
        .where(lt(retentionEventsTable.createdAt, cutoff))
        .returning({ id: retentionEventsTable.id })
    ).length;
    result.pruned.reveals = (
      await db
        .delete(passportNumberRevealsTable)
        .where(lt(passportNumberRevealsTable.createdAt, cutoff))
        .returning({ id: passportNumberRevealsTable.id })
    ).length;
  }

  // The admin's report. A manual --dry-run prints to the log only.
  if (!dryRun) {
    await db.insert(retentionEventsTable).values({
      kind: "run",
      payload: { ...result } as Record<string, unknown>,
    });
  }
  log.info({ ...result }, "retention run finished");
  return result;
};

// ------------------------------------------------------------- admin views

export interface UpcomingEntry {
  studentId: string;
  firstName: string;
  lastName: string;
  documentsPurgeAt: Date | null;
  accountDataPurgeAt: Date | null;
}

// Students whose documents or account data are purged within the next 14
// days. A hold pushes the date to the end of the hold (hold wins).
export const listUpcoming = async (
  now = new Date(),
  settings?: RetentionSettings,
): Promise<UpcomingEntry[]> => {
  const s = settings ?? (await getSettings());
  const horizon = addDays(now, NOTICE_DAYS);

  const at = (days: number | null) =>
    days === null
      ? sql<Date | null>`null`
      : sql<Date | null>`greatest(${sp.caseClosedAt} + make_interval(days => ${days}), coalesce(${sp.retentionHoldUntil}, '-infinity'))`;
  const docAt = at(s.documentsAfterCaseClosedDays);
  const accAt = at(s.accountDataAfterCaseClosedDays);

  const rows = await db
    .select({
      studentId: sp.userId,
      firstName: users.firstName,
      lastName: users.lastName,
      documentsPurgeAt: sql<
        string | null
      >`case when ${sp.documentsPurgedAt} is null then ${docAt} end`,
      accountDataPurgeAt: sql<string | null>`${accAt}`,
    })
    .from(sp)
    .innerJoin(users, eq(users.id, sp.userId))
    .where(
      and(
        eq(users.role, "student"),
        ne(users.status, "deleted"),
        isNotNull(sp.caseClosedAt),
        sql`not ${activeSinceAutoClose}`,
        or(
          s.documentsAfterCaseClosedDays === null
            ? undefined
            : and(
                isNull(sp.documentsPurgedAt),
                sql`${docAt} <= ${iso(horizon)}`,
              ),
          s.accountDataAfterCaseClosedDays === null
            ? undefined
            : sql`${accAt} <= ${iso(horizon)}`,
        ),
      ),
    )
    .orderBy(sp.caseClosedAt)
    .limit(500);

  return rows.map((r) => ({
    ...r,
    documentsPurgeAt: r.documentsPurgeAt ? new Date(r.documentsPurgeAt) : null,
    accountDataPurgeAt: r.accountDataPurgeAt
      ? new Date(r.accountDataPurgeAt)
      : null,
  }));
};

export const listRecentRuns = async (limit = 10) =>
  db
    .select({
      id: retentionEventsTable.id,
      at: retentionEventsTable.createdAt,
      payload: retentionEventsTable.payload,
    })
    .from(retentionEventsTable)
    .where(eq(retentionEventsTable.kind, "run"))
    .orderBy(desc(retentionEventsTable.createdAt))
    .limit(limit);

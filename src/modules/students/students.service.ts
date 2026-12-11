import { and, eq, isNotNull, isNull, ne } from "drizzle-orm";
import {
  consultantAssignmentsTable,
  db,
  passportNumberRevealsTable,
  studentProfilesTable,
  users,
} from "../../db/index.js";
import { userIdentityColumns } from "../../db/selections.js";
import createHttpError from "http-errors";
import { anonymizeUser, softDeleteUser } from "../../lib/service-helpers.js";
import {
  decryptPassportNumber,
  withPublicPassport,
} from "../../lib/passport-number.js";
import type { UserRole } from "../../db/types.js";
import { logger } from "../../lib/logger.js";

const caseColumns = {
  studentId: studentProfilesTable.userId,
  caseClosedAt: studentProfilesTable.caseClosedAt,
  caseClosedBy: studentProfilesTable.caseClosedBy,
  retentionHoldUntil: studentProfilesTable.retentionHoldUntil,
  documentsPurgedAt: studentProfilesTable.documentsPurgedAt,
};

// Admin: any live student. Consultant: only an actively assigned one.
// Anything else is a 404 that does not reveal whether the student exists.
const assertCanManageCase = async (
  actor: { id: string; role: UserRole },
  studentId: string,
) => {
  if (actor.role === "consultant") {
    const [assignment] = await db
      .select({ id: consultantAssignmentsTable.id })
      .from(consultantAssignmentsTable)
      .where(
        and(
          eq(consultantAssignmentsTable.consultantId, actor.id),
          eq(consultantAssignmentsTable.studentId, studentId),
          isNull(consultantAssignmentsTable.deletedAt),
        ),
      )
      .limit(1);
    if (!assignment) throw createHttpError(404, "Student not found.");
  } else if (actor.role !== "admin") {
    throw createHttpError(404, "Student not found.");
  }

  const [profile] = await db
    .select(caseColumns)
    .from(studentProfilesTable)
    .innerJoin(users, eq(users.id, studentProfilesTable.userId))
    .where(
      and(
        eq(studentProfilesTable.userId, studentId),
        eq(users.role, "student"),
        ne(users.status, "deleted"),
      ),
    )
    .limit(1);
  if (!profile) throw createHttpError(404, "Student not found.");
  return profile;
};

export const studentsService = {
  // Case closing (AKK-813). Closing starts the retention clock; reopening is
  // possible until the documents were purged. Both are idempotent.
  closeCase: async (
    actor: { id: string; role: UserRole },
    studentId: string,
  ) => {
    const profile = await assertCanManageCase(actor, studentId);
    if (profile.caseClosedAt) return profile;
    const [updated] = await db
      .update(studentProfilesTable)
      .set({
        caseClosedAt: new Date(),
        caseClosedBy: actor.id,
        inactivityNotifiedAt: null,
      })
      .where(
        and(
          eq(studentProfilesTable.userId, studentId),
          isNull(studentProfilesTable.caseClosedAt),
        ),
      )
      .returning(caseColumns);
    return updated ?? (await assertCanManageCase(actor, studentId));
  },

  reopenCase: async (
    actor: { id: string; role: UserRole },
    studentId: string,
  ) => {
    const profile = await assertCanManageCase(actor, studentId);
    if (!profile.caseClosedAt) return profile;
    if (profile.documentsPurgedAt) {
      throw createHttpError(
        409,
        "The documents were already purged; the case cannot be reopened.",
      );
    }
    // Under the purge's row lock: a purge that started first wins (the
    // WHERE then finds the documents purged), otherwise this cancels it.
    const [updated] = await db
      .update(studentProfilesTable)
      .set({
        caseClosedAt: null,
        caseClosedBy: null,
        inactivityNotifiedAt: null,
        // A reopened case is activity; the inactivity rule must not
        // close it again straight away.
        keptOpenAt: new Date(),
      })
      .where(
        and(
          eq(studentProfilesTable.userId, studentId),
          isNotNull(studentProfilesTable.caseClosedAt),
          isNull(studentProfilesTable.documentsPurgedAt),
        ),
      )
      .returning(caseColumns);
    if (!updated) {
      throw createHttpError(
        409,
        "The documents were already purged; the case cannot be reopened.",
      );
    }
    return updated;
  },

  // "Keep this case open" in answer to the inactivity notice.
  keepCaseOpen: async (
    actor: { id: string; role: UserRole },
    studentId: string,
  ) => {
    await assertCanManageCase(actor, studentId);
    const [updated] = await db
      .update(studentProfilesTable)
      .set({ keptOpenAt: new Date(), inactivityNotifiedAt: null })
      .where(
        and(
          eq(studentProfilesTable.userId, studentId),
          isNull(studentProfilesTable.caseClosedAt),
        ),
      )
      .returning(caseColumns);
    return updated ?? (await assertCanManageCase(actor, studentId));
  },

  // Legal hold (admin only): no purge before this time. null lifts it.
  setRetentionHold: async (
    actor: { id: string; role: UserRole },
    studentId: string,
    until: Date | null,
  ) => {
    await assertCanManageCase(actor, studentId);
    const [updated] = await db
      .update(studentProfilesTable)
      .set({ retentionHoldUntil: until })
      .where(eq(studentProfilesTable.userId, studentId))
      .returning(caseColumns);
    logger.warn(
      {
        audit: "retention_hold_set",
        actorId: actor.id,
        studentId,
        lifted: until === null,
      },
      "retention hold changed",
    );
    return updated!;
  },

  list: async (page: number, limit: number) => {
    const offset = (page - 1) * limit;

    const where = and(
      ne(users.status, "deleted"),
      ne(users.status, "soft_deleted"),
      eq(users.role, "student"),
    );

    const [data, total] = await Promise.all([
      db.query.users.findMany({
        limit,
        offset,
        orderBy: (table, { asc, desc }) => [
          asc(table.status),
          desc(table.createdAt),
        ],
        where,
        with: {
          studentProfile: true,
        },
      }),
      db.$count(users, where),
    ]);

    return { data: data.map(withPublicPassport), total };
  },

  getById: async (id: string) => {
    const student = await db.query.users.findFirst({
      columns: userIdentityColumns,
      where: (table, { and, eq, ne }) =>
        and(
          eq(table.id, id),
          ne(table.status, "soft_deleted"),
          ne(table.status, "deleted"),
          eq(table.role, "student"),
        ),
      with: {
        studentProfile: {
          with: {
            targetCountries: { with: { country: true } },
            languages: { with: { language: true } },
          },
        },
      },
    });

    return student ? withPublicPassport(student) : null;
  },

  // Ownership is enforced in the WHERE: the profile is returned only when its
  // user is actively assigned to this consultant. Anything else falls through
  // to the controller's 404, which doesn't reveal whether the student exists.
  getByIdForConsultant: async (consultantId: string, id: string) => {
    const assignedStudentIds = db
      .select({ id: consultantAssignmentsTable.studentId })
      .from(consultantAssignmentsTable)
      .where(
        and(
          eq(consultantAssignmentsTable.consultantId, consultantId),
          isNull(consultantAssignmentsTable.deletedAt),
        ),
      );

    const student = await db.query.users.findFirst({
      columns: userIdentityColumns,
      where: (table, { and, eq, inArray }) =>
        and(
          eq(table.id, id),
          eq(table.status, "active"),
          inArray(table.id, assignedStudentIds),
          eq(table.role, "student"),
        ),
      with: {
        studentProfile: {
          with: {
            targetCountries: { with: { country: true } },
            languages: { with: { language: true } },
          },
        },
      },
    });

    return student ? withPublicPassport(student) : null;
  },

  // The only place the full passport number leaves the server. Allowed for
  // the student themself and for a consultant actively assigned to them;
  // anyone else (including every admin) gets undefined, which the controller
  // turns into 404. Returns null when the student has no passport number.
  revealPassportNumber: async (
    actor: { id: string; role: UserRole },
    studentId: string,
  ) => {
    if (actor.role === "student") {
      if (actor.id !== studentId) return undefined;
    } else if (actor.role === "consultant") {
      const [assignment] = await db
        .select({ id: consultantAssignmentsTable.id })
        .from(consultantAssignmentsTable)
        .where(
          and(
            eq(consultantAssignmentsTable.consultantId, actor.id),
            eq(consultantAssignmentsTable.studentId, studentId),
            isNull(consultantAssignmentsTable.deletedAt),
          ),
        )
        .limit(1);
      if (!assignment) return undefined;
    } else {
      return undefined;
    }

    const [profile] = await db
      .select({
        enc: studentProfilesTable.passportNumberEnc,
        legacy: studentProfilesTable.passportNumber,
      })
      .from(studentProfilesTable)
      .where(
        and(
          eq(studentProfilesTable.userId, studentId),
          isNull(studentProfilesTable.deletedAt),
        ),
      )
      .limit(1);
    if (!profile) return undefined;
    if (profile.enc) return decryptPassportNumber(profile.enc, studentId);
    return profile.legacy ?? null;
  },

  // Audit row for a reveal (who, whose, when, request id). Written before the
  // number is sent: if it cannot be stored, nothing is revealed.
  recordPassportReveal: async (
    actor: { id: string; role: UserRole },
    studentId: string,
    requestId: string | undefined,
  ) => {
    await db.insert(passportNumberRevealsTable).values({
      actorId: actor.id,
      actorRole: actor.role,
      subjectId: studentId,
      requestId: requestId ?? null,
    });
  },

  softDeleteById: async (id: string) => {
    return await softDeleteUser(id, "student");
  },
  hardDeleteById: async (id: string) => {
    const deletedUser = await anonymizeUser(id, "student");

    return deletedUser;
  },
  inactivateById: async (id: string) => {
    const user = await db.query.users.findFirst({
      where: (table, { eq, and }) =>
        and(eq(table.id, id), eq(table.status, "active")),
    });

    if (!user || user?.role !== "student") {
      throw createHttpError(404, "User not found.");
    }

    const [inactivatedUser] = await db
      .update(users)
      .set({ status: "inactive" })
      .where(eq(users.id, id))
      .returning();

    return inactivatedUser;
  },
  activateById: async (id: string) => {
    const user = await db.query.users.findFirst({
      where: (table, { eq, and }) =>
        and(eq(table.id, id), eq(table.status, "inactive")),
    });

    if (!user || user?.role !== "student") {
      throw createHttpError(404, "User not found.");
    }

    const [activatedUser] = await db
      .update(users)
      .set({ status: "active" })
      .where(eq(users.id, id))
      .returning();

    return activatedUser;
  },
};

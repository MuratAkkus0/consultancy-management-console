// Demo data for the live demo (AKK-457): seed, remove and integrity check.
//
// Rules this file keeps:
// - Every demo user has an email under DEMO_EMAIL_DOMAIN. That domain is the
//   only marker; every other demo row hangs off a demo user (or is a demo
//   course owned by a demo consultant).
// - Seeding only INSERTs. A row that already exists is skipped, never
//   updated, so re-running is safe and real rows are never touched.
// - Removing deletes only demo rows. If any non-demo row points at a demo user
//   (e.g. a real student assigned to a demo consultant), it stops before
//   deleting anything and reports what it found.
// - Users are created through better-auth's own adapter and password hasher,
//   so demo users can sign in. No verification e-mail is sent: the fake
//   addresses must never receive mail.
import { and, eq, inArray, like, sql } from "drizzle-orm";
import {
  applicationsTable,
  appointmentsTable,
  consultantAssignmentsTable,
  consultantProfilesTable,
  conversationsTable,
  countriesTable,
  coursesTable,
  db,
  documentsTable,
  documentTypesTable,
  languagesTable,
  messagesTable,
  paymentsTable,
  studentCoursesTable,
  studentLanguagesTable,
  studentProfilesTable,
  studentRequiredDocumentsTable,
  studentTargetCountriesTable,
  users,
  type DbExecutor,
  type EducationLevel,
  type LanguageLevel,
  type TargetProgram,
} from "../../db/index.js";
import { auth } from "../../lib/auth.js";
import { passportColumns } from "../../lib/passport-number.js";
import { addS3DocumentsToDeletionQueue } from "../../lib/service-helpers.js";
import {
  CONSULTANTS,
  COUNTRIES,
  COURSES,
  DEMO_EMAIL_DOMAIN,
  DOCUMENT_TYPES,
  LANGUAGE_NAMES,
  PROGRAMS,
  STUDENTS,
  type DemoConsultant,
  type DemoProgram,
  type DemoStage,
  type DemoStudent,
} from "./data.js";

// better-auth's emailAndPassword default minimum password length.
export const MIN_DEMO_PASSWORD_LENGTH = 8;

const DAY = 24 * 60 * 60 * 1000;
const DEMO_EMAIL_PATTERN = `%@${DEMO_EMAIL_DOMAIN}`;
const DEMO_COURSE_NAMES = COURSES.map((course) => course.name);

export const demoEmail = (key: string) => `${key}@${DEMO_EMAIL_DOMAIN}`;

// --- deterministic helpers -------------------------------------------------

// Small string hash -> stable pseudo-random numbers, so a re-run produces the
// same choices for the same student.
const hash = (value: string): number => {
  let h = 2166136261;
  for (let i = 0; i < value.length; i++) {
    h ^= value.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
};

const pick = <T>(items: readonly T[], seed: string): T => {
  const item = items[hash(seed) % items.length];
  if (item === undefined) {
    throw new Error("pick() needs a non-empty list");
  }
  return item;
};

const isoDate = (date: Date) => date.toISOString().slice(0, 10);
const yearMonth = (date: Date) => date.toISOString().slice(0, 7);
const daysAgo = (now: Date, days: number) =>
  new Date(now.getTime() - days * DAY);
const daysFromNow = (now: Date, days: number) =>
  new Date(now.getTime() + days * DAY);

// The next winter-semester start (1 October) that is at least `minDays` away.
const nextWinterSemester = (now: Date, minDays = 60): Date => {
  let year = now.getUTCFullYear();
  for (;;) {
    const candidate = new Date(Date.UTC(year, 9, 1));
    if (candidate.getTime() - now.getTime() >= minDays * DAY) {
      return candidate;
    }
    year++;
  }
};

// The winter semester that started most recently before `now`.
const lastWinterSemester = (now: Date): Date => {
  const thisYear = new Date(Date.UTC(now.getUTCFullYear(), 9, 1));
  return thisYear <= now
    ? thisYear
    : new Date(Date.UTC(now.getUTCFullYear() - 1, 9, 1));
};

const semesterLabel = (start: Date) => {
  const year = start.getUTCFullYear();
  return start.getUTCMonth() >= 8
    ? `WiSe ${year}/${String(year + 1).slice(2)}`
    : `SoSe ${year}`;
};

const STAGE_ORDER: DemoStage[] = [
  "lead",
  "preparing",
  "applied",
  "admitted",
  "visa",
  "enrolled",
];
const atLeast = (stage: DemoStage, min: DemoStage) =>
  STAGE_ORDER.indexOf(stage) >= STAGE_ORDER.indexOf(min);

const GERMAN_ORDER = ["A1", "A2", "B1", "B2", "C1"] as const;

const programTrack = (level: EducationLevel): keyof typeof PROGRAMS => {
  if (level === "doctorate") return "doctorate";
  if (level === "apprentice") return "apprentice";
  if (level === "bachelor") return "bachelor";
  return "master";
};

const programsFor = (student: DemoStudent, count: number): DemoProgram[] => {
  const list = PROGRAMS[programTrack(student.target)];
  const start = hash(student.key) % list.length;
  const result: DemoProgram[] = [];
  for (let i = 0; i < Math.min(count, list.length); i++) {
    const program = list[(start + i) % list.length];
    if (program) result.push(program);
  }
  return result;
};

const programYears = (level: EducationLevel) => (level === "master" ? 2 : 3);

// --- summary types ----------------------------------------------------------

export type SeedCounts = Record<string, { inserted: number; skipped: number }>;

const counter = (counts: SeedCounts, table: string) => {
  counts[table] ??= { inserted: 0, skipped: 0 };
  return counts[table];
};

const track = (
  counts: SeedCounts,
  table: string,
  inserted: number,
  attempted: number,
) => {
  const c = counter(counts, table);
  c.inserted += inserted;
  c.skipped += attempted - inserted;
};

export interface SeedDemoOptions {
  password: string;
  now?: Date;
}

// --- reference data (insert-if-missing, never modified or removed) ----------

const ensureReferenceData = async (tx: DbExecutor, counts: SeedCounts) => {
  const countryRows = await tx
    .insert(countriesTable)
    .values(
      COUNTRIES.map((c) => ({
        countryCode: c.code,
        nameEn: c.nameEn,
        nameTr: c.nameTr,
      })),
    )
    .onConflictDoNothing({ target: countriesTable.countryCode })
    .returning({ id: countriesTable.id });
  track(counts, "countries (reference)", countryRows.length, COUNTRIES.length);

  const typeRows = await tx
    .insert(documentTypesTable)
    .values(DOCUMENT_TYPES)
    .onConflictDoNothing({ target: documentTypesTable.code })
    .returning({ id: documentTypesTable.id });
  track(
    counts,
    "document_types (reference)",
    typeRows.length,
    DOCUMENT_TYPES.length,
  );

  // languages.name has no unique constraint: look up first.
  const existingLanguages = await tx
    .select({ id: languagesTable.id, name: languagesTable.name })
    .from(languagesTable)
    .where(inArray(languagesTable.name, LANGUAGE_NAMES));
  const known = new Set(existingLanguages.map((l) => l.name));
  const missing = LANGUAGE_NAMES.filter((name) => !known.has(name));
  if (missing.length) {
    await tx.insert(languagesTable).values(missing.map((name) => ({ name })));
  }
  track(counts, "languages (reference)", missing.length, LANGUAGE_NAMES.length);

  const languages = await tx
    .select({ id: languagesTable.id, name: languagesTable.name })
    .from(languagesTable)
    .where(inArray(languagesTable.name, LANGUAGE_NAMES));
  const countries = await tx
    .select({ id: countriesTable.id, code: countriesTable.countryCode })
    .from(countriesTable)
    .where(
      inArray(
        countriesTable.countryCode,
        COUNTRIES.map((c) => c.code),
      ),
    );
  const docTypes = await tx
    .select({ id: documentTypesTable.id, code: documentTypesTable.code })
    .from(documentTypesTable)
    .where(
      inArray(
        documentTypesTable.code,
        DOCUMENT_TYPES.map((t) => t.code),
      ),
    );

  // First row per name wins if an admin created duplicates.
  const languageId = new Map<string, string>();
  for (const l of languages)
    if (!languageId.has(l.name)) languageId.set(l.name, l.id);

  return {
    languageId,
    countryId: new Map(countries.map((c) => [c.code, c.id])),
    docTypeId: new Map(docTypes.map((t) => [t.code, t.id])),
  };
};

// --- users ------------------------------------------------------------------

interface DemoUserSpec {
  key: string;
  firstName: string;
  lastName: string;
  gender: DemoConsultant["gender"];
  phone: string | null;
  birthDate: Date | null;
  role: "consultant" | "student";
  createdAt: Date;
}

const ensureUsers = async (
  specs: DemoUserSpec[],
  password: string,
  counts: SeedCounts,
): Promise<Map<string, string>> => {
  const ctx = await auth.$context;
  const emails = specs.map((s) => demoEmail(s.key));
  const existing = await db
    .select({ id: users.id, email: users.email })
    .from(users)
    .where(inArray(users.email, emails));
  const idByEmail = new Map(existing.map((u) => [u.email, u.id]));

  let inserted = 0;
  for (const spec of specs) {
    const email = demoEmail(spec.key);
    if (idByEmail.has(email)) continue;

    const user = await ctx.internalAdapter.createUser(
      {
        email,
        name: `${spec.firstName} ${spec.lastName}`,
        emailVerified: true,
        firstName: spec.firstName,
        lastName: spec.lastName,
        gender: spec.gender,
        phone: spec.phone,
        birthDate: spec.birthDate,
        role: spec.role,
        status: "active",
        preferredLanguage: "en",
        timezone: "Europe/Berlin",
      },
      { method: "admin" },
    );
    await ctx.internalAdapter.linkAccount({
      userId: user.id,
      providerId: "credential",
      accountId: user.id,
      password: await ctx.password.hash(password),
    });
    // Our own fresh row: backdate it so lists and dashboards show a history.
    await db
      .update(users)
      .set({ createdAt: spec.createdAt, updatedAt: spec.createdAt })
      .where(eq(users.id, user.id));
    idByEmail.set(email, user.id);
    inserted++;
  }
  track(counts, "users", inserted, specs.length);

  return new Map(specs.map((s) => [s.key, idByEmail.get(demoEmail(s.key))!]));
};

// --- seed -------------------------------------------------------------------

export const seedDemo = async ({
  password,
  now = new Date(),
}: SeedDemoOptions): Promise<SeedCounts> => {
  if (password.length < MIN_DEMO_PASSWORD_LENGTH) {
    throw new Error(
      `The demo password must be at least ${MIN_DEMO_PASSWORD_LENGTH} characters`,
    );
  }
  const counts: SeedCounts = {};

  const consultantByKey = new Map(CONSULTANTS.map((c) => [c.key, c]));
  for (const s of STUDENTS) {
    if (!consultantByKey.has(s.consultant)) {
      throw new Error(
        `Student ${s.key} points at unknown consultant ${s.consultant}`,
      );
    }
  }

  const joined = (monthsAgo: number, key: string) =>
    daysAgo(now, monthsAgo * 30 + (hash(key) % 20) + 2);

  // Phase 1: users (better-auth writes outside our transaction).
  const userId = await ensureUsers(
    [
      ...CONSULTANTS.map<DemoUserSpec>((c) => ({
        key: c.key,
        firstName: c.firstName,
        lastName: c.lastName,
        gender: c.gender,
        phone: c.phone,
        birthDate: null,
        role: "consultant",
        createdAt: joined(c.joinedMonthsAgo, c.key),
      })),
      ...STUDENTS.map<DemoUserSpec>((s) => ({
        key: s.key,
        firstName: s.firstName,
        lastName: s.lastName,
        gender: s.gender,
        phone: `+00 000 ${String(hash(s.key) % 10_000_000).padStart(7, "0")}`,
        birthDate: new Date(
          Date.UTC(s.birthYear, hash(s.key) % 12, (hash(`${s.key}d`) % 27) + 1),
        ),
        role: "student",
        createdAt: joined(s.joinedMonthsAgo, s.key),
      })),
    ],
    password,
    counts,
  );
  const idOf = (key: string) => {
    const id = userId.get(key);
    if (!id) throw new Error(`No user id for ${key}`);
    return id;
  };

  // A demo email that belongs to a different role means someone reused the
  // marker domain by hand. Refuse rather than build on top of it.
  const roles = await db
    .select({ id: users.id, role: users.role })
    .from(users)
    .where(inArray(users.id, [...userId.values()]));
  const roleById = new Map(roles.map((r) => [r.id, r.role]));
  for (const c of CONSULTANTS) {
    if (roleById.get(idOf(c.key)) !== "consultant") {
      throw new Error(`${demoEmail(c.key)} exists but is not a consultant`);
    }
  }
  for (const s of STUDENTS) {
    if (roleById.get(idOf(s.key)) !== "student") {
      throw new Error(`${demoEmail(s.key)} exists but is not a student`);
    }
  }

  // Phase 2: everything else, all-or-nothing.
  await db.transaction(async (tx) => {
    const ref = await ensureReferenceData(tx, counts);
    const languageId = (name: string) => {
      const id = ref.languageId.get(name);
      if (!id) throw new Error(`Language ${name} missing`);
      return id;
    };

    // Consultant profiles.
    const consultantProfiles = await tx
      .insert(consultantProfilesTable)
      .values(
        CONSULTANTS.map((c) => ({
          userId: idOf(c.key),
          bio: c.bio,
          yearsOfExperience: c.yearsOfExperience,
          specializations: c.specializations,
          languagesSpoken: c.languagesSpoken,
          education: c.education,
          maxActiveStudents: c.maxActiveStudents,
          isAvailable: true,
          canManageContent: false,
          certifications: [
            {
              name: "Certified Education Agent Counsellor",
              description:
                "Training on ethical student recruitment and German admission rules.",
              certifyingAuthority: "Demo Training Institute",
              dateOfIssuance: isoDate(daysAgo(now, 400 + (hash(c.key) % 600))),
            },
          ],
          createdAt: joined(c.joinedMonthsAgo, c.key),
        })),
      )
      .onConflictDoNothing({ target: consultantProfilesTable.userId })
      .returning({ id: consultantProfilesTable.id });
    track(
      counts,
      "consultant_profiles",
      consultantProfiles.length,
      CONSULTANTS.length,
    );

    // Student profiles (+ languages, target countries).
    const profileRows = await tx
      .insert(studentProfilesTable)
      .values(STUDENTS.map((s) => studentProfile(s, idOf(s.key), now)))
      .onConflictDoNothing({ target: studentProfilesTable.userId })
      .returning({ id: studentProfilesTable.id });
    track(counts, "student_profiles", profileRows.length, STUDENTS.length);

    const profiles = await tx
      .select({
        id: studentProfilesTable.id,
        userId: studentProfilesTable.userId,
      })
      .from(studentProfilesTable)
      .where(
        inArray(
          studentProfilesTable.userId,
          STUDENTS.map((s) => idOf(s.key)),
        ),
      );
    const profileIdByUser = new Map(profiles.map((p) => [p.userId, p.id]));
    const profileOf = (s: DemoStudent) => {
      const id = profileIdByUser.get(idOf(s.key));
      if (!id) throw new Error(`No profile for ${s.key}`);
      return id;
    };

    const languageRows = STUDENTS.flatMap((s) => {
      const levels = new Map<string, LanguageLevel>();
      levels.set(s.nativeLanguage, "C2");
      if (!levels.has("German")) levels.set("German", s.germanLevel);
      if (!levels.has("English")) levels.set("English", s.englishLevel);
      return [...levels].map(([name, level]) => ({
        studenProfileId: profileOf(s),
        languageId: languageId(name),
        level,
        certificates:
          name === "German" && level !== "A1"
            ? [`Goethe-Zertifikat ${level}`]
            : name === "English" && name !== s.nativeLanguage
              ? ["IELTS Academic"]
              : [],
      }));
    });
    const insertedLanguages = await tx
      .insert(studentLanguagesTable)
      .values(languageRows)
      .onConflictDoNothing()
      .returning({ id: studentLanguagesTable.languageId });
    track(
      counts,
      "student_languages",
      insertedLanguages.length,
      languageRows.length,
    );

    const targetRows = STUDENTS.flatMap((s) => {
      const de = ref.countryId.get("DE");
      const at = ref.countryId.get("AT");
      if (!de || !at) throw new Error("Countries DE/AT missing");
      const rows = [
        {
          studentProfileId: profileOf(s),
          countryId: de,
          priority: 1,
          notes: "First choice",
        },
      ];
      if (hash(s.key) % 3 === 0) {
        rows.push({
          studentProfileId: profileOf(s),
          countryId: at,
          priority: 2,
          notes: "Backup option",
        });
      }
      return rows;
    });
    const insertedTargets = await tx
      .insert(studentTargetCountriesTable)
      .values(targetRows)
      .onConflictDoNothing()
      .returning({ id: studentTargetCountriesTable.countryId });
    track(
      counts,
      "student_target_countries",
      insertedTargets.length,
      targetRows.length,
    );

    // Assignments: every student to their consultant. The partial unique
    // index allows one active assignment per student; a student who already
    // has one is left as is.
    const assignmentRows = STUDENTS.map((s) => ({
      consultantId: idOf(s.consultant),
      studentId: idOf(s.key),
      adminNotes: `Matched by focus area (${s.target === "apprentice" ? "Ausbildung" : s.target}).`,
      consultantNotes: assignmentNotes(s),
      createdAt: daysFromNow(joined(s.joinedMonthsAgo, s.key), 1),
    }));
    const insertedAssignments = await tx
      .insert(consultantAssignmentsTable)
      .values(assignmentRows)
      .onConflictDoNothing()
      .returning({ id: consultantAssignmentsTable.id });
    track(
      counts,
      "consultant_assignments",
      insertedAssignments.length,
      assignmentRows.length,
    );

    // Courses, identified by (consultant, name).
    const existingCourses = await tx
      .select({
        id: coursesTable.id,
        name: coursesTable.courseName,
        consultantId: coursesTable.consultantId,
      })
      .from(coursesTable)
      .where(
        and(
          inArray(coursesTable.courseName, DEMO_COURSE_NAMES),
          inArray(
            coursesTable.consultantId,
            CONSULTANTS.map((c) => idOf(c.key)),
          ),
        ),
      );
    const courseKey = (consultantId: string | null, name: string) =>
      `${consultantId}|${name}`;
    const courseIds = new Map(
      existingCourses.map((c) => [courseKey(c.consultantId, c.name), c.id]),
    );
    let coursesInserted = 0;
    for (const course of COURSES) {
      const key = courseKey(idOf(course.consultant), course.name);
      if (courseIds.has(key)) continue;
      const start = daysFromNow(now, course.startOffsetDays);
      const [row] = await tx
        .insert(coursesTable)
        .values({
          consultantId: idOf(course.consultant),
          courseName: course.name,
          courseDescription: course.description,
          level: course.level,
          schedule: course.schedule,
          startDate: isoDate(start),
          endDate: isoDate(daysFromNow(start, course.durationDays)),
          meetingLink: `https://meet.example.com/demo-${course.key}`,
          consultantNotes:
            "Demo course. Attendance list is kept in the course chat.",
          createdAt: daysAgo(start, 21),
        })
        .returning({ id: coursesTable.id });
      if (!row) throw new Error(`Course ${course.key} was not inserted`);
      courseIds.set(key, row.id);
      coursesInserted++;
    }
    track(counts, "courses", coursesInserted, COURSES.length);

    const enrollmentRows = COURSES.flatMap((course) => {
      const courseId = courseIds.get(
        courseKey(idOf(course.consultant), course.name),
      );
      if (!courseId) throw new Error(`No course id for ${course.key}`);
      const start = daysFromNow(now, course.startOffsetDays);
      return STUDENTS.filter(
        (s) =>
          course.stages.includes(s.stage) ||
          (course.maxGerman !== undefined &&
            GERMAN_ORDER.indexOf(s.germanLevel) <=
              GERMAN_ORDER.indexOf(course.maxGerman)),
      ).map((s) => ({
        courseId,
        studentId: idOf(s.key),
        createdAt: daysAgo(start, (hash(`${course.key}${s.key}`) % 10) + 1),
      }));
    });
    const insertedEnrollments = await tx
      .insert(studentCoursesTable)
      .values(enrollmentRows)
      .onConflictDoNothing()
      .returning({ id: studentCoursesTable.id });
    track(
      counts,
      "student_courses",
      insertedEnrollments.length,
      enrollmentRows.length,
    );

    // Applications, identified by (student, title).
    const studentIds = STUDENTS.map((s) => idOf(s.key));
    const existingApps = await tx
      .select({
        studentId: applicationsTable.studentId,
        title: applicationsTable.title,
      })
      .from(applicationsTable)
      .where(inArray(applicationsTable.studentId, studentIds));
    const appSeen = new Set(
      existingApps.map((a) => `${a.studentId}|${a.title}`),
    );
    const appRows = STUDENTS.flatMap((s) =>
      applicationsFor(s, idOf(s.key), idOf(s.consultant), now),
    );
    const newApps = appRows.filter(
      (a) => !appSeen.has(`${a.studentId}|${a.title}`),
    );
    if (newApps.length) await tx.insert(applicationsTable).values(newApps);
    track(counts, "applications", newApps.length, appRows.length);

    // Appointments, identified by (student, title). Slots are hourly and
    // unique per consultant, so no two of a consultant's meetings overlap.
    const existingAppts = await tx
      .select({
        studentId: appointmentsTable.studentId,
        title: appointmentsTable.title,
        consultantId: appointmentsTable.consultantId,
        scheduledAt: appointmentsTable.scheduledAt,
        durationMinutes: appointmentsTable.durationMinutes,
      })
      .from(appointmentsTable)
      .where(
        inArray(
          appointmentsTable.consultantId,
          CONSULTANTS.map((c) => idOf(c.key)),
        ),
      );
    const apptSeen = new Set(
      existingAppts.map((a) => `${a.studentId}|${a.title}`),
    );
    const busy = new Map<string, { start: number; end: number }[]>();
    for (const a of existingAppts) {
      const list = busy.get(a.consultantId) ?? [];
      list.push({
        start: a.scheduledAt.getTime(),
        end: a.scheduledAt.getTime() + a.durationMinutes * 60_000,
      });
      busy.set(a.consultantId, list);
    }
    const apptRows = [];
    let apptAttempted = 0;
    for (const s of STUDENTS) {
      const consultantId = idOf(s.consultant);
      for (const plan of appointmentsFor(s, now)) {
        apptAttempted++;
        if (apptSeen.has(`${idOf(s.key)}|${plan.title}`)) continue;
        const scheduledAt = freeSlot(
          busy,
          consultantId,
          plan.day,
          plan.durationMinutes,
          plan.day > now,
        );
        apptRows.push({
          studentId: idOf(s.key),
          consultantId,
          title: plan.title,
          description: plan.description,
          appointmentType: plan.type,
          meetingLink:
            plan.type === "online"
              ? `https://meet.example.com/demo-${hash(`${s.key}${plan.title}`).toString(36)}`
              : null,
          scheduledAt,
          durationMinutes: plan.durationMinutes,
          createdAt:
            scheduledAt < now ? daysAgo(scheduledAt, 5) : daysAgo(now, 2),
        });
      }
    }
    if (apptRows.length) await tx.insert(appointmentsTable).values(apptRows);
    track(counts, "appointments", apptRows.length, apptAttempted);

    // Direct conversation per student/consultant pair, messages only for a
    // conversation this run created.
    let convInserted = 0;
    let msgInserted = 0;
    for (const s of STUDENTS) {
      const a = idOf(s.key);
      const b = idOf(s.consultant);
      const [userAId, userBId] = a < b ? [a, b] : [b, a];
      const thread = messagesFor(s, now);
      const last = thread.at(-1);
      const [conv] = await tx
        .insert(conversationsTable)
        .values({
          type: "direct",
          userAId,
          userBId,
          lastMessageAt: last?.at ?? null,
          createdAt: thread[0]?.at ?? now,
        })
        .onConflictDoNothing()
        .returning({ id: conversationsTable.id });
      if (!conv) continue;
      convInserted++;
      await tx.insert(messagesTable).values(
        thread.map((m) => ({
          conversationId: conv.id,
          senderId: m.from === "student" ? a : b,
          body: m.body,
          createdAt: m.at,
          readAt: m.read ? new Date(m.at.getTime() + 2 * 60 * 60 * 1000) : null,
        })),
      );
      msgInserted += thread.length;
    }
    track(counts, "conversations", convInserted, STUDENTS.length);
    counter(counts, "messages").inserted += msgInserted;

    // Payments, identified by (student, note).
    const existingPayments = await tx
      .select({ studentId: paymentsTable.studentId, note: paymentsTable.note })
      .from(paymentsTable)
      .where(inArray(paymentsTable.studentId, studentIds));
    const paySeen = new Set(
      existingPayments.map((p) => `${p.studentId}|${p.note}`),
    );
    const payRows = STUDENTS.flatMap((s) => paymentsFor(s, idOf(s.key), now));
    const newPayments = payRows.filter(
      (p) => !paySeen.has(`${p.studentId}|${p.note}`),
    );
    if (newPayments.length) await tx.insert(paymentsTable).values(newPayments);
    track(counts, "payments", newPayments.length, payRows.length);

    // Required documents (no files: a requirement without an upload simply
    // shows as missing, which is the normal state for these stages).
    const reqRows = STUDENTS.filter((s) =>
      ["preparing", "applied", "admitted"].includes(s.stage),
    ).flatMap((s) =>
      requiredDocsFor(s).map((code) => {
        const documentTypeId = ref.docTypeId.get(code);
        if (!documentTypeId) throw new Error(`Document type ${code} missing`);
        return {
          studentId: idOf(s.key),
          documentTypeId,
          assignedBy: idOf(s.consultant),
          note: REQUIRED_NOTES[code] ?? null,
          createdAt: daysFromNow(joined(s.joinedMonthsAgo, s.key), 3),
        };
      }),
    );
    const insertedReqs = await tx
      .insert(studentRequiredDocumentsTable)
      .values(reqRows)
      .onConflictDoNothing()
      .returning({ id: studentRequiredDocumentsTable.id });
    track(
      counts,
      "student_required_documents",
      insertedReqs.length,
      reqRows.length,
    );
  });

  return counts;
};

// --- per-student generators ---------------------------------------------------

const FINANCE = [
  "Blocked account (Sperrkonto), funded by family",
  "Family support and personal savings",
  "Partial scholarship + blocked account",
  "Personal savings",
];

function studentProfile(s: DemoStudent, userId: string, now: Date) {
  const nextIntake = nextWinterSemester(now);
  const programs = programsFor(s, 3).map<TargetProgram>((p, i) => ({
    country: "Germany",
    university: p.university,
    program: p.program,
    degreeLevel: p.degree,
    intakeTerm: semesterLabel(
      s.stage === "enrolled" ? lastWinterSemester(now) : nextIntake,
    ),
    state: p.state,
    city: p.city,
    priority: i + 1,
    estimatedDeadline: isoDate(
      new Date(Date.UTC(nextIntake.getUTCFullYear(), 6, 15)),
    ),
    estimatedTuition: {
      amount: p.degree === "apprentice" ? 0 : 350,
      currency: "EUR",
    },
    websiteUrl: p.website,
  }));
  const gradDate = new Date(Date.UTC(s.graduationYear, 5, 30));
  const passportValidity = new Date(
    Date.UTC(
      now.getUTCFullYear() + 3 + (hash(s.key) % 5),
      hash(s.key) % 12,
      15,
    ),
  );
  return {
    userId,
    nationality: s.nationality,
    hasGreenPassport: false,
    ...passportColumns(
      `DEMO${String(hash(s.key) % 10_000_000).padStart(7, "0")}`,
      userId,
    ),
    currentEducationLevel: s.stage === "enrolled" ? s.target : s.lastGraduated,
    lastGraduatedEducationLevel: s.lastGraduated,
    currentSchool:
      s.stage === "enrolled"
        ? (programsFor(s, 1)[0]?.university ?? s.school)
        : s.school,
    currentFieldOfStudy: s.field,
    graduationYear: s.graduationYear,
    gpa: s.gpa.toFixed(2),
    targetPrograms: programs,
    targetEducationLevel: s.target,
    preferedStartDate: isoDate(
      s.stage === "enrolled" ? lastWinterSemester(now) : nextIntake,
    ),
    financeSource: pick(FINANCE, `${s.key}finance`),
    budgetRange:
      s.target === "apprentice"
        ? "Training salary covers living costs"
        : "€11,904 per year (blocked account)",
    appliedVisaBefore: atLeast(s.stage, "visa"),
    currentlyInVisaProcess: s.stage === "visa",
    passportValidity: isoDate(passportValidity),
    schengenEntry: s.stage === "enrolled" || hash(s.key) % 4 === 0,
    lastSchengenEntryDate:
      s.stage === "enrolled"
        ? isoDate(daysFromNow(lastWinterSemester(now), -20))
        : null,
    schengen90DaysUsed: false,
    previousAbroadExperience:
      hash(s.key) % 4 === 0 ? "Two-week summer school in Europe." : null,
    visaRejectionReason: null,
    countryOfResidence:
      s.stage === "enrolled" ? "Germany" : s.countryOfResidence,
    cityOfResidence:
      s.stage === "enrolled"
        ? (programsFor(s, 1)[0]?.city ?? s.cityOfResidence)
        : s.cityOfResidence,
    additionalInfo: `Demo profile – stage: ${s.stage}.`,
    isDataProcessingAccepted: true,
    educations: [
      {
        institution: s.school,
        degree:
          s.lastGraduated === "bachelor"
            ? "Bachelor"
            : s.lastGraduated === "master"
              ? "Master"
              : s.lastGraduated === "associate"
                ? "Associate degree"
                : "High school diploma",
        field: s.field,
        startDate: yearMonth(
          new Date(
            Date.UTC(
              s.graduationYear - (s.lastGraduated === "master" ? 2 : 4),
              8,
              1,
            ),
          ),
        ),
        endDate:
          s.graduationYear <= now.getUTCFullYear() ? yearMonth(gradDate) : null,
        gpa: s.gpa,
      },
    ],
    experiences:
      s.lastGraduated === "bachelor" ||
      s.lastGraduated === "master" ||
      s.lastGraduated === "associate"
        ? [
            {
              company: pick(
                [
                  "Local engineering firm",
                  "University research lab",
                  "Regional hospital",
                  "Software start-up",
                ],
                `${s.key}job`,
              ),
              position: pick(
                ["Intern", "Junior assistant", "Working student"],
                `${s.key}pos`,
              ),
              location: s.cityOfResidence,
              startDate: yearMonth(
                new Date(Date.UTC(s.graduationYear - 1, 6, 1)),
              ),
              endDate: yearMonth(
                new Date(Date.UTC(s.graduationYear - 1, 8, 1)),
              ),
              current: false,
              description: "Summer internship.",
            },
          ]
        : [],
    skills: [
      { name: "Microsoft Office", level: 4 },
      { name: "Teamwork", level: 4 },
      { name: "German", level: GERMAN_ORDER.indexOf(s.germanLevel) + 1 },
    ],
    certificates:
      s.germanLevel === "A1"
        ? []
        : [
            {
              name: `Goethe-Zertifikat ${s.germanLevel}`,
              issuer: "Goethe-Institut",
              date: yearMonth(daysAgo(now, 60 + (hash(s.key) % 200))),
            },
          ],
    references: [],
    maritalStatus: "single" as const,
  };
}

function assignmentNotes(s: DemoStudent): string[] {
  const notes = ["Initial consultation done; goals and budget discussed."];
  if (atLeast(s.stage, "preparing"))
    notes.push("Document checklist shared; language course recommended.");
  if (atLeast(s.stage, "applied"))
    notes.push("Applications submitted via uni-assist / directly.");
  if (atLeast(s.stage, "admitted"))
    notes.push("Admission received – next: blocked account and insurance.");
  if (atLeast(s.stage, "visa"))
    notes.push("Visa appointment booked at the German mission.");
  if (s.stage === "enrolled")
    notes.push("Arrived and enrolled. Follow-up after first semester.");
  return notes;
}

function applicationsFor(
  s: DemoStudent,
  studentId: string,
  consultantId: string,
  now: Date,
) {
  if (!atLeast(s.stage, "applied")) return [];
  const intake =
    s.stage === "enrolled" ? lastWinterSemester(now) : nextWinterSemester(now);
  const programs = programsFor(s, 3);
  const statuses: ("applied" | "accepted" | "rejected")[] =
    s.stage === "applied"
      ? ["applied", "applied", "applied"]
      : s.stage === "admitted"
        ? ["accepted", "rejected", "applied"]
        : ["accepted", "rejected"];
  const joinedAt = daysAgo(now, s.joinedMonthsAgo * 30);
  return programs.slice(0, statuses.length).map((p, i) => {
    const end = new Date(intake);
    end.setUTCFullYear(end.getUTCFullYear() + programYears(p.degree));
    return {
      studentId,
      consultantId,
      title: `${p.program} – ${p.university}`.slice(0, 200),
      status: statuses[i] ?? "applied",
      universityName: p.university,
      targetProgram: p.program,
      monthlySalary:
        p.monthlySalary === undefined ? null : p.monthlySalary.toFixed(2),
      websiteLink: p.website,
      targetCity: p.city,
      targetState: p.state,
      programStartDate: isoDate(intake),
      programEndDate: isoDate(end),
      consultantNotes:
        statuses[i] === "rejected"
          ? "Rejected: quota full / GPA below cut-off. Kept as reference."
          : null,
      createdAt: new Date(
        Math.min(now.getTime() - DAY, joinedAt.getTime() + (20 + i * 4) * DAY),
      ),
    };
  });
}

interface AppointmentPlan {
  title: string;
  description: string;
  type: "online" | "face_to_face";
  day: Date;
  durationMinutes: number;
}

function appointmentsFor(s: DemoStudent, now: Date): AppointmentPlan[] {
  const joinedAt = daysAgo(now, s.joinedMonthsAgo * 30);
  const plans: AppointmentPlan[] = [];
  const add = (
    title: string,
    description: string,
    day: Date,
    durationMinutes = 45,
  ) => {
    plans.push({
      title,
      description,
      day,
      durationMinutes,
      type: hash(`${s.key}${title}`) % 3 === 0 ? "face_to_face" : "online",
    });
  };
  // Never in the future for past steps: clamp to yesterday.
  const past = (d: Date) => (d >= now ? daysAgo(now, 1) : d);
  add(
    "Initial consultation",
    "Goals, budget, timeline and the right study path.",
    past(daysFromNow(joinedAt, 3)),
    60,
  );
  if (atLeast(s.stage, "preparing"))
    add(
      "Document and language plan",
      "Checklist of certified copies; choose a German course.",
      past(daysFromNow(joinedAt, 17)),
    );
  if (atLeast(s.stage, "applied"))
    add(
      "University shortlist review",
      "Final list of programmes and deadlines.",
      past(daysFromNow(joinedAt, 35)),
    );
  if (atLeast(s.stage, "admitted"))
    add(
      "Admission letter next steps",
      "Accept the offer, blocked account, health insurance.",
      past(daysAgo(now, 25)),
      30,
    );
  if (atLeast(s.stage, "visa"))
    add(
      "Visa interview preparation",
      "Mock interview and document check for the embassy appointment.",
      past(daysAgo(now, 10)),
      60,
    );
  if (s.stage === "enrolled")
    add(
      "Arrival check-in",
      "Anmeldung, residence permit, first weeks at university.",
      past(daysAgo(now, 40)),
      30,
    );
  // An upcoming meeting for everyone still in process.
  if (s.stage !== "enrolled")
    add(
      "Progress call",
      "Status update and next steps.",
      daysFromNow(now, 2 + (hash(s.key) % 12)),
      30,
    );
  return plans;
}

const SLOT_HOURS_UTC = [8, 9, 10, 11, 13, 14, 15];

// First free hourly slot on `day` (weekdays only), moving forward if the
// consultant is busy; for past days it walks backwards instead so a past
// meeting never lands in the future.
function freeSlot(
  busy: Map<string, { start: number; end: number }[]>,
  consultantId: string,
  day: Date,
  durationMinutes: number,
  forward: boolean,
): Date {
  const list = busy.get(consultantId) ?? [];
  busy.set(consultantId, list);
  const base = new Date(
    Date.UTC(day.getUTCFullYear(), day.getUTCMonth(), day.getUTCDate()),
  );
  for (let offset = 0; offset < 365; offset++) {
    const d = new Date(base.getTime() + (forward ? offset : -offset) * DAY);
    const weekday = d.getUTCDay();
    if (weekday === 0 || weekday === 6) continue;
    for (const hour of SLOT_HOURS_UTC) {
      const start = d.getTime() + hour * 60 * 60 * 1000;
      const end = start + durationMinutes * 60_000;
      if (list.some((b) => start < b.end && b.start < end)) continue;
      list.push({ start, end });
      return new Date(start);
    }
  }
  throw new Error(`No free slot for consultant ${consultantId}`);
}

interface DemoMessage {
  from: "student" | "consultant";
  body: string;
  at: Date;
  read: boolean;
}

function messagesFor(s: DemoStudent, now: Date): DemoMessage[] {
  const first = s.firstName;
  const lines: [DemoMessage["from"], string][] = [
    [
      "consultant",
      `Hi ${first}, welcome! I'm your consultant. Could you send me your transcript and a copy of your passport?`,
    ],
    ["student", "Hello, thank you! I'll upload them this week."],
  ];
  if (atLeast(s.stage, "preparing"))
    lines.push([
      "consultant",
      "Great. I also enrolled you in a German course – the link is in the course page.",
    ]);
  if (atLeast(s.stage, "applied"))
    lines.push(
      [
        "student",
        "I submitted all applications. How long does uni-assist usually take?",
      ],
      [
        "consultant",
        "Usually 4–6 weeks. I'll keep an eye on the status for you.",
      ],
    );
  if (atLeast(s.stage, "admitted"))
    lines.push(
      ["student", "I got an admission letter! 🎉"],
      [
        "consultant",
        "Congratulations! Next step: blocked account and health insurance. Let's go through it on our next call.",
      ],
    );
  if (atLeast(s.stage, "visa"))
    lines.push([
      "consultant",
      "Your visa appointment is confirmed. Please bring the original documents and two biometric photos.",
    ]);
  if (s.stage === "enrolled")
    lines.push([
      "student",
      "I arrived in Germany and finished my enrolment. Thanks for everything!",
    ]);
  if (s.stage === "lead")
    lines.push(["student", "Do I need German for an English-taught Master's?"]);

  const joinedAt = daysAgo(now, s.joinedMonthsAgo * 30 + 1);
  const span = Math.max(now.getTime() - DAY - joinedAt.getTime(), DAY);
  return lines.map(([from, body], i) => {
    const at = new Date(
      joinedAt.getTime() + Math.round((span * (i + 1)) / (lines.length + 1)),
    );
    const isLast = i === lines.length - 1;
    return {
      from,
      body,
      at,
      read: !(isLast && from === "student" && hash(s.key) % 2 === 0),
    };
  });
}

function paymentsFor(s: DemoStudent, studentId: string, now: Date) {
  if (s.stage === "lead") return [];
  const joinedAt = daysAgo(now, s.joinedMonthsAgo * 30);
  const method = pick(
    ["bank_transfer", "bank_transfer", "credit_card", "cash"] as const,
    `${s.key}pay`,
  );
  const row = (note: string, amount: number, paidAfterDays: number | null) => ({
    studentId,
    amount: amount.toFixed(2),
    currency: "EUR",
    method,
    note,
    status: paidAfterDays === null ? ("pending" as const) : ("paid" as const),
    paidAt:
      paidAfterDays === null
        ? null
        : new Date(
            Math.min(
              now.getTime() - DAY,
              joinedAt.getTime() + paidAfterDays * DAY,
            ),
          ),
    recordedById: null,
    createdAt: new Date(
      Math.min(now.getTime() - DAY, joinedAt.getTime() + 5 * DAY),
    ),
  });
  const rows = [row("Consultation package – deposit (1/2)", 450, 6)];
  if (atLeast(s.stage, "applied"))
    rows.push(
      row(
        "Consultation package – final payment (2/2)",
        450,
        atLeast(s.stage, "admitted") ? 40 : null,
      ),
    );
  if (atLeast(s.stage, "visa"))
    rows.push(
      row("Visa & relocation package", 650, s.stage === "enrolled" ? 70 : null),
    );
  return rows;
}

function requiredDocsFor(s: DemoStudent): string[] {
  const docs = ["passport", "diploma", "transcript", "cv"];
  if (s.germanLevel !== "A1") docs.push("language_certificate");
  if (s.target === "master" || s.target === "doctorate")
    docs.push("motivation_letter");
  return docs;
}

const REQUIRED_NOTES: Record<string, string> = {
  passport: "Colour scan of the photo page, valid for at least 12 more months.",
  diploma: "Certified copy plus a sworn German or English translation.",
  transcript: "All semesters, with the grading scale.",
  cv: "Tabular CV (Lebenslauf), max. 2 pages.",
  language_certificate:
    "Goethe, telc, TestDaF or IELTS – whichever is the highest.",
  motivation_letter: "One page, tailored to the first-choice programme.",
};

// --- remove -----------------------------------------------------------------

export interface CrossLink {
  table: string;
  count: number;
  detail: string;
}

export interface RemoveResult {
  demoUsers: number;
  blocked: CrossLink[];
  deleted: Record<string, number>;
  s3KeysQueued: number;
}

export const findDemoUserIds = async (
  executor: DbExecutor = db,
): Promise<string[]> => {
  const rows = await executor
    .select({ id: users.id })
    .from(users)
    .where(like(sql`lower(${users.email})`, DEMO_EMAIL_PATTERN));
  return rows.map((r) => r.id);
};

const count = async (
  executor: DbExecutor,
  query: ReturnType<typeof sql>,
): Promise<number> => {
  const result = await executor.execute<{ n: string }>(query);
  return Number(result.rows[0]?.n ?? 0);
};

// Rows that tie a demo user to real data. Deleting the demo user would delete
// or change them, so their presence blocks removal.
export const findCrossLinks = async (
  executor: DbExecutor = db,
): Promise<CrossLink[]> => {
  const demo = sql`(SELECT id FROM users WHERE lower(email) LIKE ${DEMO_EMAIL_PATTERN})`;
  const demoCourseNames = sql.join(
    DEMO_COURSE_NAMES.map((n) => sql`${n}`),
    sql`, `,
  );
  const checks: [string, string, ReturnType<typeof sql>][] = [
    [
      "consultant_assignments",
      "assignment between a demo and a non-demo user",
      sql`SELECT count(*) AS n FROM consultant_assignments WHERE (consultant_id IN ${demo}) <> (student_id IN ${demo})`,
    ],
    [
      "applications",
      "application between a demo and a non-demo user",
      sql`SELECT count(*) AS n FROM applications WHERE (consultant_id IN ${demo}) <> (student_id IN ${demo})`,
    ],
    [
      "appointments",
      "appointment between a demo and a non-demo user",
      sql`SELECT count(*) AS n FROM appointments WHERE (consultant_id IN ${demo}) <> (student_id IN ${demo})`,
    ],
    [
      "conversations",
      "conversation between a demo and a non-demo user",
      sql`SELECT count(*) AS n FROM conversations WHERE (user_a_id IN ${demo}) <> (user_b_id IN ${demo})`,
    ],
    [
      "messages",
      "message by a non-demo user in a demo conversation",
      sql`SELECT count(*) AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE c.user_a_id IN ${demo} AND c.user_b_id IN ${demo} AND m.sender_id NOT IN ${demo}`,
    ],
    [
      "courses",
      "course of a demo consultant that the seed did not create",
      sql`SELECT count(*) AS n FROM courses WHERE consultant_id IN ${demo} AND course_name NOT IN (${demoCourseNames})`,
    ],
    [
      "student_courses",
      "non-demo student enrolled in a demo course",
      sql`SELECT count(*) AS n FROM student_courses sc JOIN courses c ON c.id = sc.course_id WHERE c.consultant_id IN ${demo} AND sc.student_id NOT IN ${demo}`,
    ],
    [
      "documents",
      "document of a non-demo student uploaded by a demo user",
      sql`SELECT count(*) AS n FROM documents WHERE uploaded_by_id IN ${demo} AND student_id NOT IN ${demo}`,
    ],
    [
      "student_required_documents",
      "requirement for a non-demo student set by a demo user",
      sql`SELECT count(*) AS n FROM student_required_documents WHERE assigned_by IN ${demo} AND student_id NOT IN ${demo}`,
    ],
    [
      "payments",
      "payment of a non-demo student recorded by a demo user",
      sql`SELECT count(*) AS n FROM payments WHERE recorded_by_id IN ${demo} AND student_id NOT IN ${demo}`,
    ],
    [
      "invoices",
      "invoice created by a demo user",
      sql`SELECT count(*) AS n FROM invoices WHERE created_by_id IN ${demo}`,
    ],
    [
      "invoice_file_recoveries",
      "invoice file recovery by a demo user",
      sql`SELECT count(*) AS n FROM invoice_file_recoveries WHERE actor_id IN ${demo} OR confirmed_by_id IN ${demo}`,
    ],
    [
      "site_pages",
      "site page last edited by a demo user",
      sql`SELECT count(*) AS n FROM site_pages WHERE updated_by IN ${demo}`,
    ],
    [
      "blog_posts",
      "blog post created/edited by a demo user",
      sql`SELECT count(*) AS n FROM blog_posts WHERE created_by IN ${demo} OR updated_by IN ${demo}`,
    ],
    [
      "blog_authors",
      "blog author linked to a demo user",
      sql`SELECT count(*) AS n FROM blog_authors WHERE user_id IN ${demo}`,
    ],
  ];
  const found: CrossLink[] = [];
  for (const [table, detail, query] of checks) {
    const n = await count(executor, query);
    if (n > 0) found.push({ table, count: n, detail });
  }
  return found;
};

export const removeDemo = async ({
  dryRun = false,
} = {}): Promise<RemoveResult> => {
  return await db.transaction(async (tx) => {
    const ids = await findDemoUserIds(tx);
    const result: RemoveResult = {
      demoUsers: ids.length,
      blocked: [],
      deleted: {},
      s3KeysQueued: 0,
    };
    if (!ids.length) return result;

    result.blocked = await findCrossLinks(tx);
    if (result.blocked.length || dryRun) {
      // Count what would go, without deleting.
      if (dryRun) result.deleted = await demoCounts(tx);
      return result;
    }

    const del = async (table: string, rows: Promise<unknown[]>) => {
      result.deleted[table] = (await rows).length;
    };

    // Files a demo student uploaded during a demo: drop the rows and queue
    // the S3 objects, exactly like account deletion does.
    const docs = await tx
      .delete(documentsTable)
      .where(inArray(documentsTable.studentId, ids))
      .returning({ key: documentsTable.documentKey });
    result.deleted.documents = docs.length;
    await addS3DocumentsToDeletionQueue(
      docs.map((d) => d.key),
      tx,
    );
    result.s3KeysQueued = docs.length;

    await del(
      "conversations (+ messages)",
      tx
        .delete(conversationsTable)
        .where(
          and(
            inArray(conversationsTable.userAId, ids),
            inArray(conversationsTable.userBId, ids),
          ),
        )
        .returning({ id: conversationsTable.id }),
    );
    await del(
      "applications",
      tx
        .delete(applicationsTable)
        .where(inArray(applicationsTable.studentId, ids))
        .returning({ id: applicationsTable.id }),
    );
    await del(
      "appointments",
      tx
        .delete(appointmentsTable)
        .where(inArray(appointmentsTable.studentId, ids))
        .returning({ id: appointmentsTable.id }),
    );
    await del(
      "payments",
      tx
        .delete(paymentsTable)
        .where(inArray(paymentsTable.studentId, ids))
        .returning({ id: paymentsTable.id }),
    );
    await del(
      "student_courses",
      tx
        .delete(studentCoursesTable)
        .where(inArray(studentCoursesTable.studentId, ids))
        .returning({ id: studentCoursesTable.id }),
    );
    await del(
      "courses",
      tx
        .delete(coursesTable)
        .where(
          and(
            inArray(coursesTable.consultantId, ids),
            inArray(coursesTable.courseName, DEMO_COURSE_NAMES),
          ),
        )
        .returning({ id: coursesTable.id }),
    );
    // assigned_by has no ON DELETE action, so the cascade from student_id
    // cannot be relied on when the student and consultant go in one statement.
    await del(
      "student_required_documents",
      tx
        .delete(studentRequiredDocumentsTable)
        .where(inArray(studentRequiredDocumentsTable.studentId, ids))
        .returning({ id: studentRequiredDocumentsTable.id }),
    );
    // Profiles, accounts, sessions, assignments, consents and push
    // subscriptions cascade from users.
    await del(
      "users",
      tx
        .delete(users)
        .where(inArray(users.id, ids))
        .returning({ id: users.id }),
    );
    return result;
  });
};

// --- integrity check ----------------------------------------------------------

// Row counts of demo data per table (rows that belong to a demo user).
export const demoCounts = async (
  executor: DbExecutor = db,
): Promise<Record<string, number>> => {
  const demo = sql`(SELECT id FROM users WHERE lower(email) LIKE ${DEMO_EMAIL_PATTERN})`;
  const queries: [string, ReturnType<typeof sql>][] = [
    [
      "users (consultant)",
      sql`SELECT count(*) AS n FROM users WHERE id IN ${demo} AND role = 'consultant'`,
    ],
    [
      "users (student)",
      sql`SELECT count(*) AS n FROM users WHERE id IN ${demo} AND role = 'student'`,
    ],
    [
      "accounts (credential)",
      sql`SELECT count(*) AS n FROM accounts WHERE user_id IN ${demo} AND provider_id = 'credential'`,
    ],
    [
      "consultant_profiles",
      sql`SELECT count(*) AS n FROM consultant_profiles WHERE user_id IN ${demo}`,
    ],
    [
      "student_profiles",
      sql`SELECT count(*) AS n FROM student_profiles WHERE user_id IN ${demo}`,
    ],
    [
      "student_languages",
      sql`SELECT count(*) AS n FROM student_languages sl JOIN student_profiles sp ON sp.id = sl.student_id WHERE sp.user_id IN ${demo}`,
    ],
    [
      "student_target_countries",
      sql`SELECT count(*) AS n FROM student_target_countries t JOIN student_profiles sp ON sp.id = t.student_profile_id WHERE sp.user_id IN ${demo}`,
    ],
    [
      "consultant_assignments",
      sql`SELECT count(*) AS n FROM consultant_assignments WHERE student_id IN ${demo} AND deleted_at IS NULL`,
    ],
    [
      "courses",
      sql`SELECT count(*) AS n FROM courses WHERE consultant_id IN ${demo}`,
    ],
    [
      "student_courses",
      sql`SELECT count(*) AS n FROM student_courses WHERE student_id IN ${demo}`,
    ],
    [
      "applications",
      sql`SELECT count(*) AS n FROM applications WHERE student_id IN ${demo}`,
    ],
    [
      "appointments",
      sql`SELECT count(*) AS n FROM appointments WHERE student_id IN ${demo}`,
    ],
    [
      "conversations",
      sql`SELECT count(*) AS n FROM conversations WHERE user_a_id IN ${demo} AND user_b_id IN ${demo}`,
    ],
    [
      "messages",
      sql`SELECT count(*) AS n FROM messages WHERE sender_id IN ${demo}`,
    ],
    [
      "payments",
      sql`SELECT count(*) AS n FROM payments WHERE student_id IN ${demo}`,
    ],
    [
      "student_required_documents",
      sql`SELECT count(*) AS n FROM student_required_documents WHERE student_id IN ${demo}`,
    ],
    [
      "documents",
      sql`SELECT count(*) AS n FROM documents WHERE student_id IN ${demo}`,
    ],
  ];
  const out: Record<string, number> = {};
  for (const [name, query] of queries) out[name] = await count(executor, query);
  return out;
};

export interface IntegrityProblem {
  check: string;
  count: number;
}

// 1. Every foreign key in the public schema, read from the catalog: no child
//    row may point at a missing parent. Postgres enforces this already; the
//    check proves it for the whole database, not only demo rows.
// 2. Rules the schema cannot express, for demo rows: every demo student has a
//    profile and exactly one active assignment to an active demo consultant;
//    applications/appointments/conversations only pair a student with their
//    own consultant; nothing points at a soft-deleted user.
export const checkIntegrity = async (executor: DbExecutor = db) => {
  const fks = await executor.execute<{
    child: string;
    parent: string;
    child_cols: string[];
    parent_cols: string[];
    name: string;
  }>(sql`
    SELECT con.conname AS name,
           child.relname AS child,
           parent.relname AS parent,
           ARRAY(SELECT a.attname FROM unnest(con.conkey) WITH ORDINALITY k(n, i)
                 JOIN pg_attribute a ON a.attrelid = con.conrelid AND a.attnum = k.n ORDER BY k.i)::text[] AS child_cols,
           ARRAY(SELECT a.attname FROM unnest(con.confkey) WITH ORDINALITY k(n, i)
                 JOIN pg_attribute a ON a.attrelid = con.confrelid AND a.attnum = k.n ORDER BY k.i)::text[] AS parent_cols
    FROM pg_constraint con
    JOIN pg_class child ON child.oid = con.conrelid
    JOIN pg_class parent ON parent.oid = con.confrelid
    JOIN pg_namespace ns ON ns.oid = child.relnamespace
    WHERE con.contype = 'f' AND ns.nspname = 'public'
    ORDER BY child.relname, con.conname`);

  const problems: IntegrityProblem[] = [];
  const fkResults: { constraint: string; orphans: number }[] = [];
  for (const fk of fks.rows) {
    const notNull = sql.join(
      fk.child_cols.map((c) => sql`c.${sql.identifier(c)} IS NOT NULL`),
      sql` AND `,
    );
    const join = sql.join(
      fk.child_cols.map(
        (c, i) =>
          sql`p.${sql.identifier(fk.parent_cols[i]!)} = c.${sql.identifier(c)}`,
      ),
      sql` AND `,
    );
    const n = await count(
      executor,
      sql`SELECT count(*) AS n FROM ${sql.identifier(fk.child)} c WHERE ${notNull} AND NOT EXISTS (SELECT 1 FROM ${sql.identifier(fk.parent)} p WHERE ${join})`,
    );
    fkResults.push({
      constraint: `${fk.child}.${fk.name} -> ${fk.parent}`,
      orphans: n,
    });
    if (n > 0) problems.push({ check: `FK ${fk.name}`, count: n });
  }

  const demo = sql`(SELECT id FROM users WHERE lower(email) LIKE ${DEMO_EMAIL_PATTERN})`;
  const activeAssignment = sql`SELECT student_id, consultant_id FROM consultant_assignments WHERE deleted_at IS NULL`;
  const rules: [string, ReturnType<typeof sql>][] = [
    [
      "demo student without a student profile",
      sql`SELECT count(*) AS n FROM users u WHERE u.id IN ${demo} AND u.role = 'student' AND NOT EXISTS (SELECT 1 FROM student_profiles p WHERE p.user_id = u.id)`,
    ],
    [
      "demo consultant without a consultant profile",
      sql`SELECT count(*) AS n FROM users u WHERE u.id IN ${demo} AND u.role = 'consultant' AND NOT EXISTS (SELECT 1 FROM consultant_profiles p WHERE p.user_id = u.id)`,
    ],
    [
      "demo user without a credential account (cannot log in)",
      sql`SELECT count(*) AS n FROM users u WHERE u.id IN ${demo} AND NOT EXISTS (SELECT 1 FROM accounts a WHERE a.user_id = u.id AND a.provider_id = 'credential' AND a.password IS NOT NULL)`,
    ],
    [
      "demo user not active",
      sql`SELECT count(*) AS n FROM users WHERE id IN ${demo} AND status IS DISTINCT FROM 'active'`,
    ],
    [
      "demo student without exactly one active assignment",
      sql`SELECT count(*) AS n FROM users u WHERE u.id IN ${demo} AND u.role = 'student' AND (SELECT count(*) FROM consultant_assignments a WHERE a.student_id = u.id AND a.deleted_at IS NULL) <> 1`,
    ],
    [
      "assignment whose consultant is not an active consultant",
      sql`SELECT count(*) AS n FROM consultant_assignments a JOIN users c ON c.id = a.consultant_id WHERE a.student_id IN ${demo} AND a.deleted_at IS NULL AND (c.role <> 'consultant' OR c.status <> 'active')`,
    ],
    [
      "consultant over capacity (max_active_students)",
      sql`SELECT count(*) AS n FROM consultant_profiles p WHERE p.user_id IN ${demo} AND (SELECT count(*) FROM consultant_assignments a WHERE a.consultant_id = p.user_id AND a.deleted_at IS NULL) > p.max_active_students`,
    ],
    [
      "application not with the student's own consultant",
      sql`SELECT count(*) AS n FROM applications x WHERE x.student_id IN ${demo} AND NOT EXISTS (SELECT 1 FROM (${activeAssignment}) a WHERE a.student_id = x.student_id AND a.consultant_id = x.consultant_id)`,
    ],
    [
      "appointment not with the student's own consultant",
      sql`SELECT count(*) AS n FROM appointments x WHERE x.student_id IN ${demo} AND NOT EXISTS (SELECT 1 FROM (${activeAssignment}) a WHERE a.student_id = x.student_id AND a.consultant_id = x.consultant_id)`,
    ],
    [
      "overlapping appointments of a consultant",
      sql`SELECT count(*) AS n FROM appointments x JOIN appointments y ON x.consultant_id = y.consultant_id AND x.id < y.id AND x.deleted_at IS NULL AND y.deleted_at IS NULL AND x.scheduled_at < y.scheduled_at + make_interval(mins => y.duration_minutes) AND y.scheduled_at < x.scheduled_at + make_interval(mins => x.duration_minutes) WHERE x.consultant_id IN ${demo}`,
    ],
    [
      "conversation between users who are not assigned to each other",
      sql`SELECT count(*) AS n FROM conversations c WHERE c.user_a_id IN ${demo} AND c.user_b_id IN ${demo} AND NOT EXISTS (SELECT 1 FROM (${activeAssignment}) a WHERE (a.student_id = c.user_a_id AND a.consultant_id = c.user_b_id) OR (a.student_id = c.user_b_id AND a.consultant_id = c.user_a_id))`,
    ],
    [
      "message sender not part of its conversation",
      sql`SELECT count(*) AS n FROM messages m JOIN conversations c ON c.id = m.conversation_id WHERE m.sender_id IN ${demo} AND m.sender_id NOT IN (c.user_a_id, c.user_b_id)`,
    ],
    [
      "conversation last_message_at older than its newest message",
      sql`SELECT count(*) AS n FROM conversations c WHERE c.user_a_id IN ${demo} AND c.last_message_at < (SELECT max(created_at) FROM messages m WHERE m.conversation_id = c.id)`,
    ],
    [
      "demo course without a demo consultant",
      sql`SELECT count(*) AS n FROM courses c WHERE c.consultant_id IN ${demo} AND c.consultant_id NOT IN (SELECT id FROM users WHERE role = 'consultant')`,
    ],
    [
      "enrolment of a non-student user",
      sql`SELECT count(*) AS n FROM student_courses sc JOIN users u ON u.id = sc.student_id WHERE sc.student_id IN ${demo} AND u.role <> 'student'`,
    ],
  ];
  const ruleResults: { rule: string; violations: number }[] = [];
  for (const [rule, query] of rules) {
    const n = await count(executor, query);
    ruleResults.push({ rule, violations: n });
    if (n > 0) problems.push({ check: rule, count: n });
  }

  return { fkResults, ruleResults, problems };
};

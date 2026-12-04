// /me API: every operation is scoped to the session user. Profile and push
// subscription writes go through the SQL-recording fake (src/test/fake-db.ts)
// so the WHERE scope can be asserted; the other modules' services the
// controller delegates to are vi.fn()s, so the test pins exactly which id
// (session vs. path) reaches them.
import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type * as PushModule from "../../lib/push.js";
import type * as CoursesModule from "../courses/courses.service.js";
import type * as PaymentsModule from "../payments/payments.service.js";
import type * as ApplicationsModule from "../applications/applications.service.js";
import type * as AppointmentsModule from "../appointments/appointments.service.js";
import type * as AssignmentsModule from "../assignments/assignments.service.js";
import type * as DocumentsModule from "../documents/documents.service.js";
import type * as RequiredDocumentsModule from "../required_documents/required_documents.service.js";

const pushState = vi.hoisted(() => {
  // Read by config/env when the app is imported below.
  process.env.VAPID_PUBLIC_KEY = "test-vapid-public-key";
  return { configured: true };
});

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/auth.js", async () =>
  (await import("../../test/auth-session.js")).authModuleMock(),
);
vi.mock("../../lib/push.js", async (importOriginal) => {
  const actual = await importOriginal<typeof PushModule>();
  return {
    ...actual,
    get isPushConfigured() {
      return pushState.configured;
    },
  };
});
vi.mock("../courses/courses.service.js", async (importOriginal) => {
  const a = await importOriginal<typeof CoursesModule>();
  return {
    ...a,
    coursesService: {
      ...a.coursesService,
      listForStudent: vi.fn(),
      listForConsultant: vi.fn(),
    },
  };
});
vi.mock("../payments/payments.service.js", async (importOriginal) => {
  const a = await importOriginal<typeof PaymentsModule>();
  return {
    ...a,
    paymentsService: { ...a.paymentsService, listForStudent: vi.fn() },
  };
});
vi.mock("../applications/applications.service.js", async (importOriginal) => {
  const a = await importOriginal<typeof ApplicationsModule>();
  return {
    ...a,
    applicationsService: { ...a.applicationsService, listForStudent: vi.fn() },
  };
});
vi.mock("../appointments/appointments.service.js", async (importOriginal) => {
  const a = await importOriginal<typeof AppointmentsModule>();
  return {
    ...a,
    appointmentsService: { ...a.appointmentsService, listForStudent: vi.fn() },
  };
});
vi.mock("../assignments/assignments.service.js", async (importOriginal) => {
  const a = await importOriginal<typeof AssignmentsModule>();
  return {
    ...a,
    assignmentsService: {
      ...a.assignmentsService,
      getStudentsForConsultant: vi.fn(),
      editFeedbackForStudent: vi.fn(),
      editNotesForConsultant: vi.fn(),
      getConsultantForStudent: vi.fn(),
    },
  };
});
vi.mock("../documents/documents.service.js", async (importOriginal) => {
  const a = await importOriginal<typeof DocumentsModule>();
  return {
    ...a,
    documentsService: {
      ...a.documentsService,
      createForStudent: vi.fn(),
      confirmUploadForStudent: vi.fn(),
      listForStudent: vi.fn(),
      getDownloadUrlForStudent: vi.fn(),
      softDeleteByIdForStudent: vi.fn(),
    },
  };
});
vi.mock(
  "../required_documents/required_documents.service.js",
  async (importOriginal) => {
    const a = await importOriginal<typeof RequiredDocumentsModule>();
    return {
      ...a,
      requiredDocumentsService: {
        ...a.requiredDocumentsService,
        listForStudent: vi.fn(),
      },
    };
  },
);

import createHttpError from "http-errors";
import { fakeDb } from "../../test/fake-db.js";
import { ids, signInAs, signOut } from "../../test/auth-session.js";
import { coursesService } from "../courses/courses.service.js";
import { paymentsService } from "../payments/payments.service.js";
import { applicationsService } from "../applications/applications.service.js";
import { appointmentsService } from "../appointments/appointments.service.js";
import { assignmentsService } from "../assignments/assignments.service.js";
import { documentsService } from "../documents/documents.service.js";
import { requiredDocumentsService } from "../required_documents/required_documents.service.js";
import { listen } from "../../test/http.js";

const { app } = await import("../../app.js");
const server = listen(app);

const BASE = "/api/v1/me";
const DOC_ID = ids.entity;
const ENDPOINT = "https://push.example.test/sub/abc";

beforeEach(() => {
  fakeDb.reset();
  signOut();
  vi.clearAllMocks();
  pushState.configured = true;
});

/** No statement in the recorded SQL may carry another user's id. */
const expectNoForeignIds = () => {
  for (const q of fakeDb.queries) {
    for (const other of [ids.otherStudent, ids.otherConsultant]) {
      expect(q.params).not.toContain(other);
    }
  }
};

describe("GET /api/v1/me", () => {
  it("401 without a session", async () => {
    const res = await request(server).get(BASE);
    expect(res.status).toBe(401);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("403 for an inactive account", async () => {
    signInAs("student", { status: "inactive" });
    const res = await request(server).get(BASE);
    expect(res.status).toBe(403);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it.each(["student", "consultant", "admin"])(
    "%s reads only its own active profile",
    async (role) => {
      const me = signInAs(role);
      const profile = { id: me.id, role, status: "active" };
      fakeDb.queue(profile);

      const res = await request(server).get(`${BASE}?id=${ids.otherStudent}`);

      expect(res.status).toBe(200);
      // canManageContent (AKK-322): admin yes; here no consultant profile.
      expect(res.body).toEqual({
        ...profile,
        canManageContent: role === "admin",
      });
      const [q] = fakeDb.queries;
      expect(q!.sql).toMatch(/from "users"/);
      expect(q!.params).toEqual(expect.arrayContaining([me.id, "active"]));
      expectNoForeignIds();
    },
  );

  it("404 when the session user no longer exists or is not active", async () => {
    signInAs("student");
    const res = await request(server).get(BASE);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("User not found.");
  });
});

describe("PATCH /api/v1/me", () => {
  it("401 without a session", async () => {
    const res = await request(server)
      .patch(BASE)
      .send({ user: { firstName: "X" } });
    expect(res.status).toBe(401);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("403 for a role without an edit schema", async () => {
    signInAs("superuser");
    const res = await request(server)
      .patch(BASE)
      .send({ user: { firstName: "X" } });
    expect(res.status).toBe(403);
    expect(res.body.error).toBe("This role cannot edit its profile.");
    expect(fakeDb.writes).toHaveLength(0);
  });

  it.each([
    ["an empty body", {}],
    ["empty groups", { user: {}, studentProfile: {} }],
    ["an invalid field", { user: { image: "not-a-url" } }],
  ])("400 for %s", async (_label, body) => {
    signInAs("student");
    const res = await request(server).patch(BASE).send(body);
    expect(res.status).toBe(400);
    expect(fakeDb.queries).toHaveLength(0);
  });

  it("a student cannot edit consultant-only fields through its schema", async () => {
    signInAs("student");
    const res = await request(server)
      .patch(BASE)
      .send({ consultantProfile: { bio: "x" } });
    // The key is stripped, leaving no group -> 400, nothing written.
    expect(res.status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("student updates its own users row and student profile only", async () => {
    signInAs("student");
    const updated = { id: ids.student, firstName: "New" };
    fakeDb.on(/^select/, updated);

    const res = await request(server)
      .patch(BASE)
      .send({
        // Ids and privileged fields in the body must be ignored.
        user: {
          firstName: "New",
          id: ids.otherStudent,
          role: "admin",
          status: "active",
          email: "evil@example.test",
        },
        studentProfile: {
          nationality: "TR",
          gpa: 3.456,
          userId: ids.otherStudent,
        },
      });

    expect(res.status).toBe(200);
    expect(res.body).toEqual(updated);
    const [userUpdate, profileUpdate] = fakeDb.writes;
    expect(fakeDb.writes).toHaveLength(2);
    expect(userUpdate!.sql).toMatch(
      /^update "users" set "updated_at" = \$1, "first_name" = \$2 where "users"."id" = \$3$/,
    );
    expect(userUpdate!.params).toEqual([
      expect.any(String),
      "New",
      ids.student,
    ]);
    expect(profileUpdate!.sql).toMatch(/^update "student_profiles"/);
    expect(profileUpdate!.sql).toMatch(/"deleted_at" is null/);
    expect(profileUpdate!.sql.split(" where ")[0]).not.toMatch(/"user_id"/);
    expect(profileUpdate!.params).toEqual(
      expect.arrayContaining(["TR", "3.46", ids.student]),
    );
    // Re-read is the caller's own row.
    expect(fakeDb.queries.at(-1)!.params).toEqual(
      expect.arrayContaining([ids.student]),
    );
    expectNoForeignIds();
  });

  it.each(["student", "consultant", "admin"])(
    "%s: only touches its own users row when no profile group is sent",
    async (role) => {
      const me = signInAs(role);
      const res = await request(server)
        .patch(BASE)
        .send({ user: { lastName: "Only" } });
      expect(res.status).toBe(200);
      expect(fakeDb.writes.map((q) => q.sql.split(" ")[1])).toEqual([
        '"users"',
      ]);
      expect(fakeDb.writes[0]!.params.at(-1)).toBe(me.id);
    },
  );

  it("consultant updates its consultant profile but cannot change capacity", async () => {
    signInAs("consultant");
    const res = await request(server)
      .patch(BASE)
      .send({
        consultantProfile: { isAvailable: false, maxActiveStudents: 999 },
      });

    expect(res.status).toBe(200);
    expect(fakeDb.writes).toHaveLength(1);
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "consultant_profiles"/);
    expect(update!.sql).not.toMatch(/max_active_students/);
    expect(update!.sql).toMatch(/"deleted_at" is null/);
    expect(update!.params).toEqual(
      expect.arrayContaining([false, ids.consultant]),
    );
  });

  it("admin updates its admin profile scoped to its own id", async () => {
    signInAs("admin");
    const res = await request(server)
      .patch(BASE)
      .send({ adminProfile: { notes: ["a"] } });

    expect(res.status).toBe(200);
    expect(fakeDb.writes).toHaveLength(1);
    const [update] = fakeDb.writes;
    expect(update!.sql).toMatch(/^update "admin_profiles"/);
    expect(update!.params).toEqual(expect.arrayContaining([ids.admin]));
  });

  it("a DB failure surfaces as 500", async () => {
    signInAs("admin");
    fakeDb.once(/^update "users"/, new Error("boom"));
    const res = await request(server)
      .patch(BASE)
      .send({ user: { firstName: "X" } });
    expect(res.status).toBe(500);
  });
});

describe("DELETE /api/v1/me (close account)", () => {
  it("401 without a session", async () => {
    const res = await request(server).delete(BASE);
    expect(res.status).toBe(401);
  });

  it.each(["consultant", "admin"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await request(server).delete(BASE);
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("soft-deletes only the session student and its data", async () => {
    signInAs("student");
    fakeDb
      .once(/^update "users"/, [{ id: ids.student, status: "soft_deleted" }])
      .once(/^delete from "documents"/, [{ documentKey: "k1" }])
      .once(/^update "student_profiles"/, [{ userId: ids.student }]);

    const res = await request(server).delete(BASE);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user: { id: ids.student, status: "soft_deleted" },
      profile: { userId: ids.student },
    });
    const [userUpdate] = fakeDb.writes;
    expect(userUpdate!.params).toEqual(
      expect.arrayContaining([ids.student, "student"]),
    );
    for (const w of fakeDb.find(
      /^delete from "(sessions|push_subscriptions|documents)"/,
    )) {
      expect(w.params).toEqual([ids.student]);
    }
    expect(fakeDb.find(/^insert into "s3_deletion_queues"/)[0]!.params).toEqual(
      ["k1"],
    );
    expectNoForeignIds();
  });

  it("404 when the account is already closed", async () => {
    signInAs("student");
    const res = await request(server).delete(BASE);
    expect(res.status).toBe(404);
    // Only the guarded status update ran; no sessions/documents touched.
    expect(fakeDb.writes).toHaveLength(1);
  });
});

describe("DELETE /api/v1/me/permanent", () => {
  it("401 without a session", async () => {
    const res = await request(server).delete(`${BASE}/permanent`);
    expect(res.status).toBe(401);
  });

  it.each(["consultant", "admin"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await request(server).delete(`${BASE}/permanent`);
    expect(res.status).toBe(403);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("anonymises only the session student", async () => {
    signInAs("student");
    fakeDb.once(/^update "users"/, [{ id: ids.student, status: "deleted" }]);

    const res = await request(server).delete(`${BASE}/permanent`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: ids.student, status: "deleted" });
    const [update] = fakeDb.writes;
    expect(update!.params).toEqual(
      expect.arrayContaining([
        `deleted+${ids.student}@deleted.invalid`,
        ids.student,
        "student",
      ]),
    );
    expect(fakeDb.writes.map((q) => q.sql.split(" ")[2])).toEqual(
      expect.arrayContaining([
        '"accounts"',
        '"sessions"',
        '"student_profiles"',
      ]),
    );
    expectNoForeignIds();
  });

  it("404 for an already deleted account", async () => {
    signInAs("student");
    const res = await request(server).delete(`${BASE}/permanent`);
    expect(res.status).toBe(404);
    expect(fakeDb.writes).toHaveLength(1);
  });
});

describe("GET /api/v1/me/courses", () => {
  it("401 without a session", async () => {
    const res = await request(server).get(`${BASE}/courses`);
    expect(res.status).toBe(401);
  });

  it("403 for an admin", async () => {
    signInAs("admin");
    const res = await request(server).get(`${BASE}/courses`);
    expect(res.status).toBe(403);
    expect(coursesService.listForStudent).not.toHaveBeenCalled();
    expect(coursesService.listForConsultant).not.toHaveBeenCalled();
  });

  it("400 on an invalid page", async () => {
    signInAs("student");
    const res = await request(server).get(`${BASE}/courses?page=0`);
    expect(res.status).toBe(400);
  });

  it("student gets its enrolled courses", async () => {
    signInAs("student");
    vi.mocked(coursesService.listForStudent).mockResolvedValue({
      data: [{ id: "c1" }],
      total: 1,
    } as never);

    const res = await request(server).get(`${BASE}/courses?page=2&limit=3`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [{ id: "c1" }],
      pagination: { page: 2, limit: 3, total: 1 },
    });
    expect(coursesService.listForStudent).toHaveBeenCalledWith(
      2,
      3,
      ids.student,
    );
    expect(coursesService.listForConsultant).not.toHaveBeenCalled();
  });

  it("consultant gets the courses it owns", async () => {
    signInAs("consultant");
    vi.mocked(coursesService.listForConsultant).mockResolvedValue({
      data: [],
      total: 0,
    });

    const res = await request(server).get(`${BASE}/courses`);

    expect(res.status).toBe(200);
    expect(res.body.pagination).toEqual({ page: 1, limit: 20, total: 0 });
    expect(coursesService.listForConsultant).toHaveBeenCalledWith(
      1,
      20,
      ids.consultant,
    );
    expect(coursesService.listForStudent).not.toHaveBeenCalled();
  });

  it("propagates service errors", async () => {
    signInAs("consultant");
    vi.mocked(coursesService.listForConsultant).mockRejectedValue(
      createHttpError(404, "Consultant not found."),
    );
    const res = await request(server).get(`${BASE}/courses`);
    expect(res.status).toBe(404);
  });
});

// Student-only list endpoints: same shape, the session id is the scope.
describe.each([
  [
    "payments",
    () => vi.mocked(paymentsService.listForStudent),
    "sortBy=amount&order=asc",
    { sortBy: "amount", order: "asc" },
    "sortBy=nope",
  ],
  [
    "applications",
    () => vi.mocked(applicationsService.listForStudent),
    "status=accepted",
    { status: "accepted" },
    "status=nope",
  ],
  [
    "appointments",
    () => vi.mocked(appointmentsService.listForStudent),
    "from=2026-01-01",
    { from: new Date("2026-01-01").toISOString() },
    "from=not-a-date",
  ],
  [
    "documents",
    () => vi.mocked(documentsService.listForStudent),
    `documentTypeId=${ids.entity2}`,
    { documentTypeId: ids.entity2 },
    "documentTypeId=nope",
  ],
] as const)("GET /api/v1/me/%s", (path, fn, qs, parsed, badQs) => {
  const url = `${BASE}/${path}`;

  it("401 without a session", async () => {
    const res = await request(server).get(url);
    expect(res.status).toBe(401);
  });

  it.each(["consultant", "admin"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await request(server).get(url);
    expect(res.status).toBe(403);
    expect(fn()).not.toHaveBeenCalled();
  });

  it("400 on an invalid filter", async () => {
    signInAs("student");
    const res = await request(server).get(`${url}?${badQs}`);
    expect(res.status).toBe(400);
    expect(fn()).not.toHaveBeenCalled();
  });

  it("lists the session student's own rows", async () => {
    signInAs("student");
    fn().mockResolvedValue({ data: [{ id: "r1" }], total: 1 } as never);

    const res = await request(server).get(
      `${url}?${qs}&page=1&limit=5&studentId=${ids.otherStudent}`,
    );

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [{ id: "r1" }],
      pagination: { page: 1, limit: 5, total: 1 },
    });
    expect(fn()).toHaveBeenCalledTimes(1);
    const [studentId, params] = fn().mock.calls[0]! as unknown as [
      string,
      Record<string, unknown>,
    ];
    expect(studentId).toBe(ids.student);
    // Unknown query keys (e.g. another student's id) are stripped.
    expect(params).not.toHaveProperty("studentId");
    expect(JSON.parse(JSON.stringify(params))).toMatchObject({
      page: 1,
      limit: 5,
      ...parsed,
    });
  });

  it("propagates service errors", async () => {
    signInAs("student");
    fn().mockRejectedValue(new Error("boom"));
    const res = await request(server).get(url);
    expect(res.status).toBe(500);
  });
});

describe("GET /api/v1/me/assignments", () => {
  const fn = () => vi.mocked(assignmentsService.getStudentsForConsultant);

  it("401 without a session", async () => {
    const res = await request(server).get(`${BASE}/assignments`);
    expect(res.status).toBe(401);
  });

  it.each(["student", "admin"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await request(server).get(`${BASE}/assignments`);
    expect(res.status).toBe(403);
    expect(fn()).not.toHaveBeenCalled();
  });

  it("400 on an invalid limit", async () => {
    signInAs("consultant");
    const res = await request(server).get(`${BASE}/assignments?limit=0`);
    expect(res.status).toBe(400);
  });

  it("lists the session consultant's assigned students", async () => {
    signInAs("consultant");
    fn().mockResolvedValue({ data: [{ id: "a1" }], total: 4 } as never);

    const res = await request(server).get(`${BASE}/assignments?page=2&limit=2`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      data: [{ id: "a1" }],
      pagination: { page: 2, limit: 2, total: 4 },
    });
    expect(fn()).toHaveBeenCalledWith(ids.consultant, 2, 2);
  });

  it("propagates service errors", async () => {
    signInAs("consultant");
    fn().mockRejectedValue(new Error("boom"));
    const res = await request(server).get(`${BASE}/assignments`);
    expect(res.status).toBe(500);
  });
});

describe("PATCH /api/v1/me/assignments (student feedback)", () => {
  const fn = () => vi.mocked(assignmentsService.editFeedbackForStudent);
  const url = `${BASE}/assignments`;

  it("401 without a session", async () => {
    const res = await request(server).patch(url).send({ studentFeedback: "x" });
    expect(res.status).toBe(401);
  });

  it.each(["consultant", "admin"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await request(server).patch(url).send({ studentFeedback: "x" });
    expect(res.status).toBe(403);
    expect(fn()).not.toHaveBeenCalled();
  });

  it("400 on blank feedback", async () => {
    signInAs("student");
    const res = await request(server)
      .patch(url)
      .send({ studentFeedback: "  " });
    expect(res.status).toBe(400);
    expect(fn()).not.toHaveBeenCalled();
  });

  it("updates the session student's own assignment", async () => {
    signInAs("student");
    fn().mockResolvedValue({ id: "a1", studentFeedback: "great" } as never);

    const res = await request(server)
      .patch(url)
      .send({ studentFeedback: " great ", studentId: ids.otherStudent });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: "a1", studentFeedback: "great" });
    expect(fn()).toHaveBeenCalledWith(ids.student, {
      studentFeedback: "great",
    });
  });

  it("404 when the student has no active assignment", async () => {
    signInAs("student");
    fn().mockRejectedValue(createHttpError(404, "Assignment not found."));
    const res = await request(server).patch(url).send({ studentFeedback: "x" });
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Assignment not found.");
  });
});

describe("PATCH /api/v1/me/assignments/:id (consultant notes)", () => {
  const fn = () => vi.mocked(assignmentsService.editNotesForConsultant);
  const url = `${BASE}/assignments/${ids.student}`;
  const body = { consultantNotes: ["note"] };

  it("401 without a session", async () => {
    const res = await request(server).patch(url).send(body);
    expect(res.status).toBe(401);
  });

  it.each(["student", "admin"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await request(server).patch(url).send(body);
    expect(res.status).toBe(403);
    expect(fn()).not.toHaveBeenCalled();
  });

  it.each([
    ["a non-uuid id", `${BASE}/assignments/nope`, body],
    ["an empty note", url, { consultantNotes: [""] }],
  ])("400 for %s", async (_label, path, payload) => {
    signInAs("consultant");
    const res = await request(server).patch(path).send(payload);
    expect(res.status).toBe(400);
    expect(fn()).not.toHaveBeenCalled();
  });

  it("scopes by session consultant id + path student id", async () => {
    signInAs("consultant");
    fn().mockResolvedValue({ id: "a1", consultantNotes: ["note"] } as never);

    const res = await request(server)
      .patch(url)
      .send({ ...body, consultantId: ids.otherConsultant });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: "a1", consultantNotes: ["note"] });
    expect(fn()).toHaveBeenCalledWith(ids.consultant, ids.student, body);
  });

  it("404 for a student not assigned to the consultant", async () => {
    signInAs("consultant");
    fn().mockRejectedValue(createHttpError(404, "Assignment not found."));
    const res = await request(server).patch(url).send(body);
    expect(res.status).toBe(404);
  });
});

describe("GET /api/v1/me/consultant", () => {
  const fn = () => vi.mocked(assignmentsService.getConsultantForStudent);

  it("401 without a session", async () => {
    const res = await request(server).get(`${BASE}/consultant`);
    expect(res.status).toBe(401);
  });

  it.each(["consultant", "admin"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await request(server).get(`${BASE}/consultant`);
    expect(res.status).toBe(403);
    expect(fn()).not.toHaveBeenCalled();
  });

  it("returns the session student's consultant", async () => {
    signInAs("student");
    fn().mockResolvedValue({
      id: "a1",
      consultant: { id: ids.consultant },
    } as never);
    const res = await request(server).get(`${BASE}/consultant`);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: "a1", consultant: { id: ids.consultant } });
    expect(fn()).toHaveBeenCalledWith(ids.student);
  });

  it("returns null when no consultant is assigned", async () => {
    signInAs("student");
    fn().mockResolvedValue(undefined);
    const res = await request(server).get(`${BASE}/consultant`);
    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
  });

  it("propagates service errors", async () => {
    signInAs("student");
    fn().mockRejectedValue(new Error("boom"));
    const res = await request(server).get(`${BASE}/consultant`);
    expect(res.status).toBe(500);
  });
});

describe("POST /api/v1/me/documents", () => {
  const fn = () => vi.mocked(documentsService.createForStudent);
  const url = `${BASE}/documents`;
  const body = {
    documentName: "passport.pdf",
    documentTypeId: ids.entity2,
    mimeType: "application/pdf",
    sizeBytes: 1234,
  };

  it("401 without a session", async () => {
    const res = await request(server).post(url).send(body);
    expect(res.status).toBe(401);
  });

  it.each(["consultant", "admin"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await request(server).post(url).send(body);
    expect(res.status).toBe(403);
    expect(fn()).not.toHaveBeenCalled();
  });

  it("400 for a disallowed mime type", async () => {
    signInAs("student");
    const res = await request(server)
      .post(url)
      .send({ ...body, mimeType: "application/x-msdownload" });
    expect(res.status).toBe(400);
    expect(fn()).not.toHaveBeenCalled();
  });

  it("creates the upload intent in the session student's area", async () => {
    signInAs("student");
    const result = {
      document: { id: DOC_ID },
      upload: { url: "u", fields: {} },
    };
    fn().mockResolvedValue(result as never);

    const res = await request(server)
      .post(url)
      .send({ ...body, studentId: ids.otherStudent });

    expect(res.status).toBe(201);
    expect(res.body).toEqual(result);
    expect(fn()).toHaveBeenCalledWith(ids.student, body);
  });

  it("404 for an unknown document type", async () => {
    signInAs("student");
    fn().mockRejectedValue(createHttpError(404, "Document type not found."));
    const res = await request(server).post(url).send(body);
    expect(res.status).toBe(404);
  });
});

// Per-document routes: session student id + path document id.
describe.each([
  [
    "post",
    `${BASE}/documents/${DOC_ID}/confirm`,
    `${BASE}/documents/nope/confirm`,
    () => vi.mocked(documentsService.confirmUploadForStudent),
  ],
  [
    "get",
    `${BASE}/documents/${DOC_ID}/download-url`,
    `${BASE}/documents/nope/download-url`,
    () => vi.mocked(documentsService.getDownloadUrlForStudent),
  ],
  [
    "delete",
    `${BASE}/documents/${DOC_ID}`,
    `${BASE}/documents/nope`,
    () => vi.mocked(documentsService.softDeleteByIdForStudent),
  ],
] as const)("%s %s", (method, url, badUrl, fn) => {
  it("401 without a session", async () => {
    const res = await request(server)[method](url);
    expect(res.status).toBe(401);
  });

  it.each(["consultant", "admin"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await request(server)[method](url);
    expect(res.status).toBe(403);
    expect(fn()).not.toHaveBeenCalled();
  });

  it("400 on a non-uuid id", async () => {
    signInAs("student");
    const res = await request(server)[method](badUrl);
    expect(res.status).toBe(400);
    expect(fn()).not.toHaveBeenCalled();
  });

  it("passes the session student id as owner scope", async () => {
    signInAs("student");
    fn().mockResolvedValue({ id: DOC_ID, ok: true } as never);
    const res = await request(server)[method](url);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ id: DOC_ID, ok: true });
    expect(fn()).toHaveBeenCalledWith(ids.student, DOC_ID);
  });

  it("404 for a document the student does not own", async () => {
    signInAs("student");
    fn().mockRejectedValue(createHttpError(404, "Document not found."));
    const res = await request(server)[method](url);
    expect(res.status).toBe(404);
    expect(res.body.error).toBe("Document not found.");
  });
});

describe("GET /api/v1/me/required-documents", () => {
  const fn = () => vi.mocked(requiredDocumentsService.listForStudent);
  const url = `${BASE}/required-documents`;

  it("401 without a session", async () => {
    const res = await request(server).get(url);
    expect(res.status).toBe(401);
  });

  it.each(["consultant", "admin"])("403 for %s", async (role) => {
    signInAs(role);
    const res = await request(server).get(url);
    expect(res.status).toBe(403);
    expect(fn()).not.toHaveBeenCalled();
  });

  it("lists the session student's required documents", async () => {
    signInAs("student");
    fn().mockResolvedValue([{ id: "r1", fulfilled: false }] as never);
    const res = await request(server).get(url);
    expect(res.status).toBe(200);
    expect(res.body).toEqual([{ id: "r1", fulfilled: false }]);
    expect(fn()).toHaveBeenCalledWith(ids.student);
  });

  it("propagates service errors", async () => {
    signInAs("student");
    fn().mockRejectedValue(new Error("boom"));
    const res = await request(server).get(url);
    expect(res.status).toBe(500);
  });
});

describe("GET /api/v1/me/push-subscriptions/vapid-public-key", () => {
  const url = `${BASE}/push-subscriptions/vapid-public-key`;

  it("401 without a session", async () => {
    const res = await request(server).get(url);
    expect(res.status).toBe(401);
  });

  it.each(["student", "consultant", "admin"])(
    "returns the public key to a signed-in %s",
    async (role) => {
      signInAs(role);
      const res = await request(server).get(url);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ publicKey: "test-vapid-public-key" });
    },
  );

  it("503 when push is not configured", async () => {
    signInAs("student");
    pushState.configured = false;
    const res = await request(server).get(url);
    expect(res.status).toBe(503);
    // 5xx messages are not exposed by the error handler.
    expect(res.body).not.toHaveProperty("publicKey");
  });
});

describe("POST /api/v1/me/push-subscriptions", () => {
  const url = `${BASE}/push-subscriptions`;
  const body = {
    endpoint: ENDPOINT,
    expirationTime: 1_800_000_000_000,
    keys: {
      p256dh: "BNcRdreALRFXTkOOUHK1EtK2wtaz5Ry4YfYCA",
      auth: "tBHItJI5svbpez7KI4CCXg",
    },
  };

  it("401 without a session", async () => {
    const res = await request(server).post(url).send(body);
    expect(res.status).toBe(401);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it.each([
    ["an http endpoint", { ...body, endpoint: "http://push.example.test/x" }],
    ["a non-base64url key", { ...body, keys: { ...body.keys, auth: "a b" } }],
    ["missing keys", { endpoint: ENDPOINT }],
  ])("400 for %s", async (_label, payload) => {
    signInAs("student");
    const res = await request(server).post(url).send(payload);
    expect(res.status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("503 (no write) when push is not configured", async () => {
    signInAs("student");
    pushState.configured = false;
    const res = await request(server).post(url).send(body);
    expect(res.status).toBe(503);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("201 on a new subscription owned by the session user", async () => {
    signInAs("consultant");
    fakeDb.queue([{ created: true }]);

    const res = await request(server)
      .post(url)
      .set("User-Agent", "a".repeat(600))
      .send({ ...body, userId: ids.otherStudent });

    expect(res.status).toBe(201);
    expect(res.body).toEqual({ endpoint: ENDPOINT });
    const [insert] = fakeDb.writes;
    expect(insert!.sql).toMatch(/^insert into "push_subscriptions"/);
    expect(insert!.sql).toMatch(/on conflict \("endpoint"\) do update/);
    expect(insert!.params).toContain(ids.consultant);
    // User-Agent is truncated to 512 chars (insert + update set).
    const agents = insert!.params.filter(
      (p) => typeof p === "string" && p.startsWith("aaa"),
    );
    expect(agents).toEqual(["a".repeat(512), "a".repeat(512)]);
    expect(insert!.params).toContain(
      new Date(body.expirationTime).toISOString(),
    );
    expectNoForeignIds();
  });

  it("200 when the endpoint already existed; keeps the stored agent when none is sent", async () => {
    signInAs("student");
    fakeDb.queue([{ created: false }]);

    const res = await request(server)
      .post(url)
      .set("User-Agent", "")
      .send({ ...body, expirationTime: null });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ endpoint: ENDPOINT });
    const [insert] = fakeDb.writes;
    // Update set without user_agent.
    const setClause = insert!.sql.split("do update set")[1]!;
    expect(setClause).not.toMatch(/"user_agent"/);
    expect(insert!.params).toContain(ids.student);
  });
});

describe("DELETE /api/v1/me/push-subscriptions", () => {
  const url = `${BASE}/push-subscriptions`;

  it("401 without a session", async () => {
    const res = await request(server).delete(url).send({ endpoint: ENDPOINT });
    expect(res.status).toBe(401);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("400 for a missing endpoint", async () => {
    signInAs("student");
    const res = await request(server).delete(url).send({});
    expect(res.status).toBe(400);
    expect(fakeDb.writes).toHaveLength(0);
  });

  it("deletes only the session user's subscription with that endpoint", async () => {
    signInAs("admin");
    const res = await request(server)
      .delete(url)
      .send({ endpoint: ENDPOINT, userId: ids.otherStudent });

    expect(res.status).toBe(204);
    expect(res.text).toBe("");
    const [del] = fakeDb.writes;
    expect(del!.sql).toMatch(
      /^delete from "push_subscriptions" where \("push_subscriptions"."user_id" = \$1 and "push_subscriptions"."endpoint" = \$2\)$/,
    );
    expect(del!.params).toEqual([ids.admin, ENDPOINT]);
  });

  it("works even when push is not configured (cleanup stays possible)", async () => {
    signInAs("student");
    pushState.configured = false;
    const res = await request(server).delete(url).send({ endpoint: ENDPOINT });
    expect(res.status).toBe(204);
    expect(fakeDb.writes).toHaveLength(1);
  });

  it("a DB failure surfaces as 500", async () => {
    signInAs("student");
    fakeDb.queue(new Error("boom"));
    const res = await request(server).delete(url).send({ endpoint: ENDPOINT });
    expect(res.status).toBe(500);
  });
});

// Push notification fan-out: who is notified, with which payload, and that
// closed/erased accounts and the sender are skipped. lib/push.js is mocked so
// no web-push call is made; the database is the SQL-recording fake.
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ configured: true }));
const { sendPushToUsers, log } = vi.hoisted(() => ({
  sendPushToUsers: vi.fn(() => Promise.resolve()),
  log: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() },
}));

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);
vi.mock("../../lib/push.js", () => ({
  get isPushConfigured() {
    return state.configured;
  },
  sendPushToUsers,
}));
vi.mock("../../lib/logger.js", () => ({
  logger: { child: () => log },
}));

import { fakeDb } from "../../test/fake-db.js";
import { ids } from "../../test/auth-session.js";
import * as notifications from "./push.notifications.js";

const { PUSH_URLS } = notifications;

// dispatch() is fire-and-forget; the fake DB only uses microtasks, so one
// macrotask turn lets the whole task settle.
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

const activeUsersQuery = () => fakeDb.find(/from "users"/).at(-1)!;

beforeEach(() => {
  fakeDb.reset();
  vi.clearAllMocks();
  state.configured = true;
});

describe("when push is not configured", () => {
  it("does nothing at all", async () => {
    state.configured = false;
    notifications.notifyApplicationCreated({
      id: "app-1",
      studentId: ids.student,
    });
    notifications.notifyNewMessage({
      conversationId: ids.entity,
      senderId: ids.student,
    });
    await settle();
    expect(fakeDb.queries).toHaveLength(0);
    expect(sendPushToUsers).not.toHaveBeenCalled();
  });
});

describe("notifyNewMessage", () => {
  const message = { conversationId: ids.entity, senderId: ids.student };

  it("notifies only the other participant, filtered to live accounts", async () => {
    fakeDb
      .once(/from "conversations"/, {
        userAId: ids.student,
        userBId: ids.consultant,
      })
      .once(/from "users" "users"/, { name: "Ayşe" })
      .once(/^select "id" from "users"/, [{ id: ids.consultant }]);

    notifications.notifyNewMessage(message);
    await settle();

    const [conv] = fakeDb.find(/from "conversations"/);
    expect(conv!.params).toContain(ids.entity);
    const active = activeUsersQuery();
    // Sender is excluded before the status lookup.
    expect(active.params).toEqual([ids.consultant, "soft_deleted", "deleted"]);
    expect(active.sql).toMatch(/"status" is null or .*"status" not in/);
    expect(sendPushToUsers).toHaveBeenCalledTimes(1);
    expect(sendPushToUsers).toHaveBeenCalledWith(
      [ids.consultant],
      {
        title: "Yeni mesajınız var",
        body: "Ayşe size bir mesaj gönderdi.",
        url: PUSH_URLS.messages,
        tag: `conversation:${ids.entity}`,
      },
      { urgency: "high" },
    );
  });

  it("drops a recipient whose account is closed", async () => {
    fakeDb
      .once(/from "conversations"/, {
        userAId: ids.student,
        userBId: ids.consultant,
      })
      .once(/from "users" "users"/, { name: "Ayşe" })
      .once(/^select "id" from "users"/, []);

    notifications.notifyNewMessage(message);
    await settle();

    expect(sendPushToUsers).toHaveBeenCalledWith(
      [],
      expect.any(Object),
      expect.any(Object),
    );
  });

  it("sends nothing when the conversation is gone", async () => {
    fakeDb.once(/from "users" "users"/, { name: "Ayşe" });

    notifications.notifyNewMessage(message);
    await settle();

    expect(fakeDb.find(/^select "id" from "users"/)).toHaveLength(0);
    expect(sendPushToUsers).not.toHaveBeenCalled();
  });

  it("sends nothing when the sender is gone", async () => {
    fakeDb.once(/from "conversations"/, {
      userAId: ids.student,
      userBId: ids.consultant,
    });

    notifications.notifyNewMessage(message);
    await settle();

    expect(sendPushToUsers).not.toHaveBeenCalled();
  });

  it("skips the lookup entirely when there is no other participant", async () => {
    fakeDb
      .once(/from "conversations"/, {
        userAId: ids.student,
        userBId: ids.student,
      })
      .once(/from "users" "users"/, { name: "Ayşe" });

    notifications.notifyNewMessage(message);
    await settle();

    expect(fakeDb.find(/^select "id" from "users"/)).toHaveLength(0);
    expect(sendPushToUsers).not.toHaveBeenCalled();
  });

  it("logs (and never throws) when the database fails", async () => {
    fakeDb.on(/from "conversations"/, new Error("db down"));

    expect(() => notifications.notifyNewMessage(message)).not.toThrow();
    await settle();

    expect(sendPushToUsers).not.toHaveBeenCalled();
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ notification: "message" }),
      "notification could not be sent",
    );
  });
});

describe("single-student notifications", () => {
  const cases = [
    [
      "notifyApplicationCreated",
      () =>
        notifications.notifyApplicationCreated({
          id: "x1",
          studentId: ids.student,
        }),
      "Yeni başvurunuz var",
      PUSH_URLS.applications,
      "application:x1",
    ],
    [
      "notifyApplicationUpdated",
      () =>
        notifications.notifyApplicationUpdated({
          id: "x1",
          studentId: ids.student,
        }),
      "Başvurunuzda güncelleme var",
      PUSH_URLS.applications,
      "application:x1",
    ],
    [
      "notifyAppointmentCreated",
      () =>
        notifications.notifyAppointmentCreated({
          id: "x2",
          studentId: ids.student,
        }),
      "Yeni randevunuz var",
      PUSH_URLS.appointments,
      "appointment:x2",
    ],
    [
      "notifyAppointmentUpdated",
      () =>
        notifications.notifyAppointmentUpdated({
          id: "x2",
          studentId: ids.student,
        }),
      "Randevunuzda güncelleme var",
      PUSH_URLS.appointments,
      "appointment:x2",
    ],
    [
      "notifyAppointmentCancelled",
      () =>
        notifications.notifyAppointmentCancelled({
          id: "x2",
          studentId: ids.student,
        }),
      "Randevunuz iptal edildi",
      PUSH_URLS.appointments,
      "appointment:x2",
    ],
    [
      "notifyPaymentCreated",
      () =>
        notifications.notifyPaymentCreated({
          id: "x3",
          studentId: ids.student,
        }),
      "Yeni bir ödeme kaydınız var",
      PUSH_URLS.payments,
      "payment:x3",
    ],
    [
      "notifyPaymentUpdated (became paid)",
      () =>
        notifications.notifyPaymentUpdated(
          { id: "x3", studentId: ids.student, status: "paid" },
          true,
        ),
      "Ödemeniz onaylandı",
      PUSH_URLS.payments,
      "payment:x3",
    ],
    [
      "notifyPaymentUpdated (other change)",
      () =>
        notifications.notifyPaymentUpdated(
          { id: "x3", studentId: ids.student, status: "pending" },
          false,
        ),
      "Ödeme kaydınızda güncelleme var",
      PUSH_URLS.payments,
      "payment:x3",
    ],
    [
      "notifyDocumentRequested",
      () =>
        notifications.notifyDocumentRequested({
          id: "x4",
          studentId: ids.student,
        }),
      "Sizden yeni bir evrak istendi",
      PUSH_URLS.documents,
      "required-document:x4",
    ],
  ] as const;

  it.each(cases)(
    "%s notifies the student",
    async (_name, notify, title, url, tag) => {
      fakeDb.queue([{ id: ids.student }]);

      notify();
      await settle();

      expect(activeUsersQuery().params).toEqual([
        ids.student,
        "soft_deleted",
        "deleted",
      ]);
      expect(sendPushToUsers).toHaveBeenCalledWith(
        [ids.student],
        expect.objectContaining({ title, url, tag }),
        undefined,
      );
    },
  );

  it("does not leak the status to the payload body", async () => {
    fakeDb.queue([{ id: ids.student }]);
    notifications.notifyPaymentUpdated(
      { id: "x3", studentId: ids.student, status: "secret-status" },
      false,
    );
    await settle();
    const [, payload] = sendPushToUsers.mock.calls[0] as unknown as [
      string[],
      { body: string },
    ];
    expect(JSON.stringify(payload)).not.toContain("secret-status");
  });
});

describe("course notifications", () => {
  const courseId = ids.entity2;

  it("notifyCourseEnrolled names the course to the enrolled student", async () => {
    fakeDb
      .once(/from "courses"/, { courseName: "IELTS" })
      .once(/^select "id" from "users"/, [{ id: ids.student }]);

    notifications.notifyCourseEnrolled({ courseId, studentId: ids.student });
    await settle();

    expect(fakeDb.find(/from "courses"/)[0]!.params).toContain(courseId);
    expect(sendPushToUsers).toHaveBeenCalledWith(
      [ids.student],
      {
        title: "Yeni bir kursa kaydedildiniz",
        body: '"IELTS" kursuna kaydınız yapıldı.',
        url: PUSH_URLS.courses,
        tag: `course:${courseId}`,
      },
      undefined,
    );
  });

  it("notifyCourseUnenrolled tells the student", async () => {
    fakeDb
      .once(/from "courses"/, { courseName: "IELTS" })
      .once(/^select "id" from "users"/, [{ id: ids.student }]);

    notifications.notifyCourseUnenrolled({ courseId, studentId: ids.student });
    await settle();

    expect(sendPushToUsers).toHaveBeenCalledWith(
      [ids.student],
      expect.objectContaining({
        title: "Kurs kaydınız kaldırıldı",
        body: '"IELTS" kursundaki kaydınız kaldırıldı.',
      }),
      undefined,
    );
  });

  it.each([
    [
      "notifyCourseEnrolled",
      () =>
        notifications.notifyCourseEnrolled({
          courseId,
          studentId: ids.student,
        }),
    ],
    [
      "notifyCourseUnenrolled",
      () =>
        notifications.notifyCourseUnenrolled({
          courseId,
          studentId: ids.student,
        }),
    ],
  ])("%s sends nothing for an unknown course", async (_name, notify) => {
    notify();
    await settle();
    expect(sendPushToUsers).not.toHaveBeenCalled();
  });

  it("notifyCourseUpdated fans out to live enrolments only", async () => {
    fakeDb
      .once(/from "student_courses"/, [
        { studentId: ids.student },
        { studentId: ids.otherStudent },
      ])
      .once(/^select "id" from "users"/, [{ id: ids.student }]);

    notifications.notifyCourseUpdated({ id: courseId, courseName: "IELTS" });
    await settle();

    const [enrolments] = fakeDb.find(/from "student_courses"/);
    expect(enrolments!.sql).toMatch(/"deleted_at" is null/);
    expect(enrolments!.params).toEqual([courseId]);
    expect(activeUsersQuery().params).toEqual([
      ids.student,
      ids.otherStudent,
      "soft_deleted",
      "deleted",
    ]);
    expect(sendPushToUsers).toHaveBeenCalledWith(
      [ids.student],
      {
        title: "Kursunuzda güncelleme var",
        body: '"IELTS" kursunda bir güncelleme yapıldı.',
        url: PUSH_URLS.courses,
        tag: `course:${courseId}`,
      },
      undefined,
    );
  });

  it("notifyCourseCancelled notifies every enrolled student", async () => {
    fakeDb
      .once(/from "student_courses"/, [{ studentId: ids.student }])
      .once(/^select "id" from "users"/, [{ id: ids.student }]);

    notifications.notifyCourseCancelled({ id: courseId, courseName: "IELTS" });
    await settle();

    expect(sendPushToUsers).toHaveBeenCalledWith(
      [ids.student],
      expect.objectContaining({
        title: "Kursunuz iptal edildi",
        body: '"IELTS" kursu iptal edildi.',
      }),
      undefined,
    );
  });

  it("a course with no enrolments sends nothing", async () => {
    notifications.notifyCourseCancelled({ id: courseId, courseName: "IELTS" });
    await settle();
    expect(fakeDb.find(/^select "id" from "users"/)).toHaveLength(0);
    expect(sendPushToUsers).not.toHaveBeenCalled();
  });

  it("notifyCourseAssignedToConsultant notifies the consultant", async () => {
    fakeDb.queue([{ id: ids.consultant }]);

    notifications.notifyCourseAssignedToConsultant({
      id: courseId,
      courseName: "IELTS",
      consultantId: ids.consultant,
    });
    await settle();

    expect(activeUsersQuery().params).toContain(ids.consultant);
    expect(sendPushToUsers).toHaveBeenCalledWith(
      [ids.consultant],
      {
        title: "Size yeni bir kurs atandı",
        body: '"IELTS" kursu size atandı.',
        url: PUSH_URLS.courses,
        tag: `course:${courseId}`,
      },
      undefined,
    );
  });
});

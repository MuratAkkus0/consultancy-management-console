// Document notifications: who gets told about an upload or a review, through
// which channel, and who is deliberately left out. Mail and push transports
// are mocked; the database is the SQL-recording fake.
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../db/db.js", async () =>
  (await import("../../test/fake-db.js")).fakeDbModule(),
);

const transport = vi.hoisted(() => ({
  email: true,
  push: true,
  sendMail: vi.fn((_options: unknown) => Promise.resolve()),
  sendPushToUser: vi.fn((_userId: string, _payload: unknown) =>
    Promise.resolve(),
  ),
}));
vi.mock("../../lib/email/mailer.js", () => ({
  get isEmailConfigured() {
    return transport.email;
  },
  sendMail: transport.sendMail,
}));
vi.mock("../../lib/push.js", () => ({
  get isPushConfigured() {
    return transport.push;
  },
  sendPushToUser: transport.sendPushToUser,
}));

const logError = vi.hoisted(() => vi.fn());
vi.mock("../../lib/logger.js", () => {
  const child = () => ({
    error: logError,
    warn: vi.fn(),
    info: vi.fn(),
    debug: vi.fn(),
    child,
  });
  return { logger: child() };
});

import { fakeDb } from "../../test/fake-db.js";
import { ids } from "../../test/auth-session.js";

const { notifyDocumentReviewed, notifyDocumentUploaded } =
  await import("./documents.notifications.js");

const TYPE_ID = "00000000-0000-4000-8000-0000000000f1";

const person = (
  id: string,
  role: "admin" | "consultant" | "student",
  status: string | null = "active",
) => ({
  id,
  name: `${role} name`,
  email: `${role}@example.test`,
  role,
  status,
  preferredLanguage: null as string | null,
});

const doc = (uploadedById: string) => ({
  id: "doc-1",
  studentId: ids.student,
  uploadedById,
  documentTypeId: TYPE_ID,
  documentName: "passport.pdf",
  updatedAt: new Date("2026-01-02T03:04:05Z"),
});

// Notifications are fire-and-forget; let the background task finish.
const settle = () => new Promise((resolve) => setTimeout(resolve, 20));

const withContext = (
  people: ReturnType<typeof person>[],
  typeName = "Passport",
) => {
  fakeDb.on(/from "document_types"/, typeName ? { name: typeName } : undefined);
  fakeDb.on(/from "users"/, people);
};

beforeEach(() => {
  fakeDb.reset();
  transport.email = true;
  transport.push = true;
  transport.sendMail.mockClear();
  transport.sendPushToUser.mockClear();
  logError.mockClear();
});

describe("notifyDocumentUploaded", () => {
  it("tells the active consultant when a student uploads their own document", async () => {
    fakeDb.on(/from "consultant_assignments"/, {
      consultantId: ids.consultant,
    });
    withContext([
      person(ids.student, "student"),
      person(ids.consultant, "consultant"),
    ]);

    notifyDocumentUploaded(doc(ids.student));
    await settle();

    const [assignment] = fakeDb.find(/from "consultant_assignments"/);
    expect(assignment!.params).toContain(ids.student);
    expect(assignment!.sql).toMatch(/"deleted_at" is null/);
    expect(fakeDb.find(/from "users"/)[0]!.params).toEqual([
      ids.student,
      ids.consultant,
    ]);

    expect(transport.sendMail).toHaveBeenCalledOnce();
    expect(transport.sendMail.mock.calls[0]![0]).toEqual(
      expect.objectContaining({
        to: "consultant@example.test",
        subject: expect.stringContaining("Öğrenciniz yeni bir belge yükledi"),
      }),
    );
    expect(transport.sendPushToUser).toHaveBeenCalledExactlyOnceWith(
      ids.consultant,
      expect.objectContaining({ tag: "document:doc-1", url: "/dashboard" }),
    );
    // The push payload never carries the document name.
    expect(
      JSON.stringify(transport.sendPushToUser.mock.calls[0]![1]),
    ).not.toContain("passport.pdf");
  });

  it("does nothing for a self-upload when the student has no consultant", async () => {
    notifyDocumentUploaded(doc(ids.student));
    await settle();

    expect(fakeDb.find(/from "users"/)).toHaveLength(0);
    expect(transport.sendMail).not.toHaveBeenCalled();
    expect(transport.sendPushToUser).not.toHaveBeenCalled();
  });

  it("tells the student when their consultant uploads for them", async () => {
    withContext([
      person(ids.student, "student"),
      person(ids.consultant, "consultant"),
    ]);

    notifyDocumentUploaded(doc(ids.consultant));
    await settle();

    // The uploader is known; no assignment lookup is needed.
    expect(fakeDb.find(/from "consultant_assignments"/)).toHaveLength(0);
    expect(transport.sendMail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        to: "student@example.test",
        text: expect.stringContaining("Danışmanınız"),
      }),
    );
    expect(transport.sendPushToUser).toHaveBeenCalledExactlyOnceWith(
      ids.student,
      expect.objectContaining({ title: "Hesabınıza yeni bir evrak eklendi" }),
    );
  });

  it("writes the e-mail in the recipient's own language", async () => {
    withContext([
      { ...person(ids.student, "student"), preferredLanguage: "de" },
      person(ids.consultant, "consultant"),
    ]);

    notifyDocumentUploaded(doc(ids.consultant));
    await settle();

    expect(transport.sendMail).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({
        to: "student@example.test",
        text: expect.stringContaining("Ihr Berater"),
      }),
    );
  });

  it("tells the student, without naming the admin, when an admin uploads", async () => {
    withContext([person(ids.student, "student"), person(ids.admin, "admin")]);

    notifyDocumentUploaded(doc(ids.admin));
    await settle();

    expect(transport.sendMail).toHaveBeenCalledOnce();
    const mail = transport.sendMail.mock.calls[0]![0] as {
      to: string;
      html: string;
    };
    expect(mail.to).toBe("student@example.test");
    expect(mail.html).not.toContain("admin name");
    expect(transport.sendPushToUser).toHaveBeenCalledWith(
      ids.student,
      expect.any(Object),
    );
  });

  it("leaves an upload by any other role unnotified", async () => {
    withContext([
      person(ids.student, "student"),
      person(ids.otherStudent, "student"),
    ]);

    notifyDocumentUploaded(doc(ids.otherStudent));
    await settle();

    expect(transport.sendMail).not.toHaveBeenCalled();
    expect(transport.sendPushToUser).not.toHaveBeenCalled();
  });

  it.each(["soft_deleted", "deleted"])("skips a %s student", async (status) => {
    withContext([
      person(ids.student, "student", status),
      person(ids.consultant, "consultant"),
    ]);

    notifyDocumentUploaded(doc(ids.consultant));
    await settle();

    expect(transport.sendMail).not.toHaveBeenCalled();
    expect(transport.sendPushToUser).not.toHaveBeenCalled();
  });

  it("treats a null status as active", async () => {
    withContext([
      person(ids.student, "student", null),
      person(ids.consultant, "consultant"),
    ]);

    notifyDocumentUploaded(doc(ids.consultant));
    await settle();

    expect(transport.sendPushToUser).toHaveBeenCalledOnce();
  });

  it("skips when the document type is gone", async () => {
    withContext(
      [person(ids.student, "student"), person(ids.consultant, "consultant")],
      "",
    );

    notifyDocumentUploaded(doc(ids.consultant));
    await settle();

    expect(transport.sendPushToUser).not.toHaveBeenCalled();
  });

  it("still pushes when email is not configured", async () => {
    transport.email = false;
    withContext([
      person(ids.student, "student"),
      person(ids.consultant, "consultant"),
    ]);

    notifyDocumentUploaded(doc(ids.consultant));
    await settle();

    expect(transport.sendMail).not.toHaveBeenCalled();
    expect(transport.sendPushToUser).toHaveBeenCalledOnce();
  });

  it("does no work at all when neither channel is configured", async () => {
    transport.email = false;
    transport.push = false;

    notifyDocumentUploaded(doc(ids.consultant));
    await settle();

    expect(fakeDb.queries).toHaveLength(0);
    expect(transport.sendPushToUser).not.toHaveBeenCalled();
  });

  it("logs instead of throwing when delivery fails", async () => {
    withContext([
      person(ids.student, "student"),
      person(ids.consultant, "consultant"),
    ]);
    transport.sendMail.mockRejectedValueOnce(new Error("smtp down"));

    expect(() => notifyDocumentUploaded(doc(ids.consultant))).not.toThrow();
    await settle();

    expect(logError).toHaveBeenCalledWith(
      expect.objectContaining({ notification: "upload" }),
      "notification could not be sent",
    );
  });
});

describe("notifyDocumentReviewed", () => {
  it("tells the student which consultant reviewed the document", async () => {
    withContext([
      person(ids.student, "student"),
      person(ids.consultant, "consultant"),
    ]);

    notifyDocumentReviewed(ids.consultant, doc(ids.student), "accepted");
    await settle();

    expect(fakeDb.find(/from "users"/)[0]!.params).toEqual([
      ids.student,
      ids.consultant,
    ]);
    expect(transport.sendMail).toHaveBeenCalledOnce();
    const mail = transport.sendMail.mock.calls[0]![0] as {
      to: string;
      html: string;
    };
    expect(mail.to).toBe("student@example.test");
    expect(mail.html).toContain("consultant name");
    expect(transport.sendPushToUser).toHaveBeenCalledExactlyOnceWith(
      ids.student,
      expect.objectContaining({
        title: "Evrakınız incelendi",
        tag: "document:doc-1",
      }),
    );
  });

  it("does not name an admin reviewer", async () => {
    withContext([person(ids.student, "student"), person(ids.admin, "admin")]);

    notifyDocumentReviewed(ids.admin, doc(ids.student), "rejected");
    await settle();

    const mail = transport.sendMail.mock.calls[0]![0] as { html: string };
    expect(mail.html).not.toContain("admin name");
    expect(transport.sendPushToUser).toHaveBeenCalledWith(
      ids.student,
      expect.any(Object),
    );
  });

  it("ignores a reviewer with any other role", async () => {
    withContext([
      person(ids.student, "student"),
      person(ids.otherStudent, "student"),
    ]);

    notifyDocumentReviewed(ids.otherStudent, doc(ids.student), "accepted");
    await settle();

    expect(transport.sendMail).not.toHaveBeenCalled();
    expect(transport.sendPushToUser).not.toHaveBeenCalled();
  });

  it("skips when the reviewer account is closed", async () => {
    withContext([
      person(ids.student, "student"),
      person(ids.consultant, "consultant", "deleted"),
    ]);

    notifyDocumentReviewed(ids.consultant, doc(ids.student), "accepted");
    await settle();

    expect(transport.sendPushToUser).not.toHaveBeenCalled();
  });
});

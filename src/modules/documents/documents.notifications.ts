import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  consultantAssignmentsTable,
  db,
  type documentsTable,
  documentTypesTable,
  users,
} from "../../db/index.js";
import { env } from "../../config/env.js";
import {
  isEmailConfigured,
  sendMail,
  type MailOptions,
} from "../../lib/email/mailer.js";
import {
  isPushConfigured,
  sendPushToUser,
  type PushPayload,
} from "../../lib/push.js";
import { PUSH_URLS } from "../notifications/push.notifications.js";
import {
  documentReviewedByAdminForStudentEmail,
  documentReviewedForStudentEmail,
  documentUploadedByAdminForStudentEmail,
  documentUploadedForConsultantEmail,
  documentUploadedForStudentEmail,
} from "../../lib/email/templates.js";
import type { ReviewDocumentDTO } from "./documents.types.js";
import { logger } from "../../lib/logger.js";
import { errorCodes } from "../../lib/log-fields.js";

const log = logger.child({ module: "documents.notifications" });

const dashboardUrl = `${env.APP_WEB_URL}/dashboard`;

export type NotifiableDocument = Pick<
  typeof documentsTable.$inferSelect,
  "id" | "studentId" | "uploadedById" | "documentTypeId" | "documentName"
> & { updatedAt: Date };

const NON_NOTIFIABLE_STATUSES = new Set(["soft_deleted", "deleted"]);

interface Person {
  id: string;
  name: string;
  email: string;
  language: string | null;
  role: "admin" | "consultant" | "student";
}

const loadContext = async (documentTypeId: string, personIds: string[]) => {
  const [documentType, people] = await Promise.all([
    db.query.documentTypesTable.findFirst({
      where: eq(documentTypesTable.id, documentTypeId),
      columns: { name: true },
    }),
    db.query.users.findMany({
      where: inArray(users.id, personIds),
      columns: {
        id: true,
        name: true,
        email: true,
        preferredLanguage: true,
        role: true,
        status: true,
      },
    }),
  ]);

  const byId = new Map<string, Person>();
  for (const person of people) {
    if (person.status && NON_NOTIFIABLE_STATUSES.has(person.status)) continue;
    byId.set(person.id, {
      id: person.id,
      name: person.name,
      email: person.email,
      language: person.preferredLanguage,
      role: person.role,
    });
  }

  return { documentTypeName: documentType?.name, person: byId };
};

const loadActiveConsultantId = async (studentId: string) => {
  const assignment = await db.query.consultantAssignmentsTable.findFirst({
    where: and(
      eq(consultantAssignmentsTable.studentId, studentId),
      isNull(consultantAssignmentsTable.deletedAt),
    ),
    columns: { consultantId: true },
  });
  return assignment?.consultantId;
};

// Email and push are independent channels: each is a no-op when its own
// transport is not configured, and a failure in one never blocks the other.
const deliver = async (
  userId: string,
  email: MailOptions,
  push: PushPayload,
): Promise<void> => {
  await Promise.all([
    isEmailConfigured ? sendMail(email) : undefined,
    sendPushToUser(userId, push),
  ]);
};

const dispatch = (label: string, task: () => Promise<void>): void => {
  if (!isEmailConfigured && !isPushConfigured) return;

  void task().catch((err: unknown) => {
    log.error(
      { ...errorCodes(err), notification: label },
      "notification could not be sent",
    );
  });
};

export const notifyDocumentUploaded = (document: NotifiableDocument): void =>
  dispatch("upload", async () => {
    const selfUpload = document.uploadedById === document.studentId;

    const counterpartId = selfUpload
      ? await loadActiveConsultantId(document.studentId)
      : document.uploadedById;

    if (!counterpartId) return;

    const { documentTypeName, person } = await loadContext(
      document.documentTypeId,
      [document.studentId, counterpartId],
    );
    const student = person.get(document.studentId);
    const counterpart = person.get(counterpartId);
    if (!student || !counterpart || !documentTypeName) return;

    const shared = {
      documentName: document.documentName,
      documentTypeName,
      url: dashboardUrl,
      uploadedAt: document.updatedAt,
    };
    const tag = `document:${document.id}`;

    if (selfUpload) {
      await deliver(
        counterpart.id,
        {
          to: counterpart.email,
          ...documentUploadedForConsultantEmail({
            recipientName: counterpart.name,
            locale: counterpart.language,
            uploaderName: student.name,
            ...shared,
          }),
        },
        {
          title: "Öğrenciniz yeni bir evrak yükledi",
          body: `${student.name} yeni bir evrak yükledi.`,
          url: PUSH_URLS.documents,
          tag,
        },
      );
      return;
    }

    const studentPush: PushPayload = {
      title: "Hesabınıza yeni bir evrak eklendi",
      body: "Hesabınıza yeni bir evrak yüklendi.",
      url: PUSH_URLS.documents,
      tag,
    };

    if (counterpart.role === "admin") {
      await deliver(
        student.id,
        {
          to: student.email,
          ...documentUploadedByAdminForStudentEmail({
            recipientName: student.name,
            locale: student.language,
            ...shared,
          }),
        },
        studentPush,
      );
      return;
    }

    // Any other role reaching here is left unnotified on purpose.
    if (counterpart.role !== "consultant") return;

    await deliver(
      student.id,
      {
        to: student.email,
        ...documentUploadedForStudentEmail({
          recipientName: student.name,
          locale: student.language,
          uploaderName: counterpart.name,
          ...shared,
        }),
      },
      studentPush,
    );
  });

export const notifyDocumentReviewed = (
  reviewerId: string,
  document: NotifiableDocument,
  reviewStatus: ReviewDocumentDTO["reviewStatus"],
): void =>
  dispatch("review→student", async () => {
    const { documentTypeName, person } = await loadContext(
      document.documentTypeId,
      [document.studentId, reviewerId],
    );
    const student = person.get(document.studentId);
    const reviewer = person.get(reviewerId);
    if (!student || !reviewer || !documentTypeName) return;

    const shared = {
      recipientName: student.name,
      locale: student.language,
      documentName: document.documentName,
      documentTypeName,
      reviewStatus,
      url: dashboardUrl,
      reviewedAt: document.updatedAt,
    };
    const push: PushPayload = {
      title: "Evrakınız incelendi",
      body: "Yüklediğiniz bir evrak incelendi.",
      url: PUSH_URLS.documents,
      tag: `document:${document.id}`,
    };

    if (reviewer.role === "admin") {
      await deliver(
        student.id,
        {
          to: student.email,
          ...documentReviewedByAdminForStudentEmail(shared),
        },
        push,
      );
      return;
    }

    // Any other role reaching here is left unnotified on purpose.
    if (reviewer.role !== "consultant") return;

    await deliver(
      student.id,
      {
        to: student.email,
        ...documentReviewedForStudentEmail({
          ...shared,
          reviewerName: reviewer.name,
        }),
      },
      push,
    );
  });

import { relations } from "drizzle-orm";
import {
  index,
  integer,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { users } from "./auth.js";
import { documentTypesTable } from "./document_types.js";
import { timestamps } from "./_shared.js";

// Storage lifecycle: are the bytes actually in S3? A row is born "pending"
// (upload intent); the client confirms after the direct-to-S3 upload succeeds.
export const documentStatusEnum = pgEnum("document_status_enum", [
  "pending",
  "uploaded",
]);

// Review lifecycle: has the assigned consultant checked the content? Kept as
// a separate column on purpose — it answers a different question than status.
export const documentReviewStatusEnum = pgEnum("document_review_status_enum", [
  "pending",
  "accepted",
  "rejected",
]);

export const documentsTable = pgTable(
  "documents",
  {
    id: uuid().defaultRandom().primaryKey(),
    studentId: uuid("student_id")
      .notNull()
      .references(() => users.id, { onDelete: "cascade" }),
    // Who put this file into the student's area. Equals studentId for a
    // self-upload; the consultant's id when a consultant uploads on the
    // student's behalf. Provenance for audit and delete authorization.
    uploadedById: uuid("uploaded_by_id")
      .notNull()
      .references(() => users.id),
    documentTypeId: uuid("document_type_id")
      .notNull()
      .references(() => documentTypesTable.id),
    status: documentStatusEnum("status").notNull().default("pending"),
    reviewStatus: documentReviewStatusEnum("review_status")
      .notNull()
      .default("pending"),
    // The original file name as the user uploaded it; used as the download
    // name via Content-Disposition. Not a title — never edited.
    documentName: varchar("document_name", { length: 255 }).notNull(),
    // S3 object key. Server-generated, never client-supplied
    documentKey: text("document_key").notNull().unique(),
    // Bucket holding the object. Null = the installation's own bucket (every
    // row from before AKK-810); set at create time when the firm bucket is
    // active. Reads and deletes use this, never the current setting, so a
    // migration or a later bucket change leaves no orphans. Never client
    // supplied; internal, not in API responses.
    bucket: text("bucket"),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    // ETag of the object confirm verified. A download re-checks it, because a
    // presigned POST stays usable for its TTL and could replace the bytes
    // after confirm (AKK-178 F1). Null for rows confirmed before it existed.
    storedEtag: text("stored_etag"),
    // Set when a download found a different object than the confirmed one;
    // such a row is never served again. Internal, not in API responses.
    integrityFailedAt: timestamp("integrity_failed_at", { withTimezone: true }),
    ...timestamps,
  },
  (t) => [index("documents_student_id_idx").on(t.studentId)],
);

export const documentsRelations = relations(documentsTable, ({ one }) => ({
  student: one(users, {
    fields: [documentsTable.studentId],
    references: [users.id],
  }),
  documentType: one(documentTypesTable, {
    fields: [documentsTable.documentTypeId],
    references: [documentTypesTable.id],
  }),
}));

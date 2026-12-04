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
import { invoicesTable } from "./invoices.js";

export const invoiceFileRecoveryStatusEnum = pgEnum(
  "invoice_file_recovery_status",
  ["pending", "confirmed"],
);

// Why the stored PDF had to be replaced: its bytes no longer match the ETag
// pinned at confirm, or the object is gone.
export const invoiceFileRecoveryReasonEnum = pgEnum(
  "invoice_file_recovery_reason",
  ["integrity_failed", "missing"],
);

// Audit trail of invoice file recoveries (AKK-302). The invoice keeps its id
// and number; only its file pointer moves to a NEW key. The old object is
// never overwritten or deleted (GoBD), so every row links the old and the new
// object with the admin who did it and when. Rows are never deleted, and the
// FKs have no cascade: deleting an invoice or a user with a recovery is
// blocked rather than losing the trail.
export const invoiceFileRecoveriesTable = pgTable(
  "invoice_file_recoveries",
  {
    id: uuid().defaultRandom().primaryKey(),
    invoiceId: uuid("invoice_id")
      .notNull()
      .references(() => invoicesTable.id),
    status: invoiceFileRecoveryStatusEnum("status")
      .notNull()
      .default("pending"),
    reason: invoiceFileRecoveryReasonEnum("reason").notNull(),
    oldFileKey: text("old_file_key").notNull(),
    // Null for invoices confirmed before ETags were recorded.
    oldEtag: text("old_etag"),
    // Server-generated, never reused (unique, and never an invoice's old key).
    newFileKey: text("new_file_key").notNull().unique(),
    // Set when the recovery is confirmed: pins the verified new bytes.
    newEtag: text("new_etag"),
    fileName: varchar("file_name", { length: 255 }).notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    // Admin who started the recovery, and the one who confirmed it.
    actorId: uuid("actor_id")
      .notNull()
      .references(() => users.id),
    confirmedById: uuid("confirmed_by_id").references(() => users.id),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
    confirmedAt: timestamp("confirmed_at", { withTimezone: true }),
  },
  (t) => [index("invoice_file_recoveries_invoice_id_idx").on(t.invoiceId)],
);

export const invoiceFileRecoveriesRelations = relations(
  invoiceFileRecoveriesTable,
  ({ one }) => ({
    invoice: one(invoicesTable, {
      fields: [invoiceFileRecoveriesTable.invoiceId],
      references: [invoicesTable.id],
    }),
  }),
);

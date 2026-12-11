import {
  boolean,
  check,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import { sql } from "drizzle-orm";

// One row per installation (AKK-813, design-b B2). `id` is always true, so a
// second row cannot exist. A null period means that purge is switched off;
// switching it off is an explicit, logged admin action (retention_events).
export const retentionSettingsTable = pgTable(
  "retention_settings",
  {
    id: boolean().primaryKey().default(true),
    documentsAfterCaseClosedDays: integer("documents_after_case_closed_days"),
    accountDataAfterCaseClosedDays: integer(
      "account_data_after_case_closed_days",
    ),
    // Inactivity rule (Aegis addendum): months without activity before the
    // consultant is asked; null = rule off.
    inactivityMonths: integer("inactivity_months"),
    // First time the purge job ran here. The first 7 days are a dry-run.
    firstRunAt: timestamp("first_run_at", { withTimezone: true }),
    updatedBy: uuid("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    check("retention_settings_singleton", sql`${t.id} = true`),
    check(
      "retention_settings_documents_days_range",
      sql`${t.documentsAfterCaseClosedDays} IS NULL OR ${t.documentsAfterCaseClosedDays} BETWEEN 30 AND 730`,
    ),
    check(
      "retention_settings_account_days_range",
      sql`${t.accountDataAfterCaseClosedDays} IS NULL OR ${t.accountDataAfterCaseClosedDays} BETWEEN 30 AND 3650`,
    ),
    check(
      "retention_settings_inactivity_range",
      sql`${t.inactivityMonths} IS NULL OR ${t.inactivityMonths} BETWEEN 6 AND 120`,
    ),
  ],
);

// Audit of retention: settings changes and purge runs. Ids and counts only,
// never content. Kept 12 months (the purge job prunes it). No foreign keys, so
// the rows survive an erased account and stay pseudonymous.
export const retentionEventsTable = pgTable("retention_events", {
  id: uuid().primaryKey().defaultRandom(),
  kind: text().notNull(),
  actorId: uuid("actor_id"),
  payload: jsonb().$type<Record<string, unknown>>().notNull().default({}),
  createdAt: timestamp("created_at", { withTimezone: true })
    .notNull()
    .defaultNow(),
});

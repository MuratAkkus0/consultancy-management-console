import { index, pgTable, text, timestamp, uuid } from "drizzle-orm/pg-core";

// One row per reveal of a full passport number (AKK-809, Aegis addendum):
// who looked at whose number, when, and under which request id. Never the
// number. Plain uuid columns without foreign keys on purpose: the rows
// outlive the accounts and stay pseudonymous when an account is erased.
// Retention: 12 months (purge job, follow-up).
export const passportNumberRevealsTable = pgTable(
  "passport_number_reveals",
  {
    id: uuid().primaryKey().defaultRandom(),
    actorId: uuid("actor_id").notNull(),
    actorRole: text("actor_role").notNull(),
    subjectId: uuid("subject_id").notNull(),
    requestId: text("request_id"),
    createdAt: timestamp("created_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (t) => [
    index("passport_number_reveals_subject_idx").on(t.subjectId, t.createdAt),
    index("passport_number_reveals_created_idx").on(t.createdAt),
  ],
);

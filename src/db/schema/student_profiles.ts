import {
  boolean,
  customType,
  date,
  integer,
  jsonb,
  numeric,
  pgEnum,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import { relations } from "drizzle-orm";
import { users } from "./auth.js";
import { timestamps } from "./_shared.js";
import { studentTargetCountriesTable } from "./student_target_countries.js";
import { studentLanguagesTable } from "./student_languages.js";
import type {
  Certificate,
  Education,
  Experience,
  Reference,
  Skill,
  TargetProgram,
} from "../types.js";

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType: () => "bytea",
});

export const educationLevelEnum = pgEnum("education_level", [
  "primary",
  "secondary",
  "high_school",
  "associate",
  "apprentice",
  "bachelor",
  "master",
  "doctorate",
]);

export const maritalStatusEnum = pgEnum("marital_status", [
  "single",
  "married",
  "divorced",
  "widowed",
]);

export const studentProfilesTable = pgTable("student_profiles", {
  id: uuid().primaryKey().defaultRandom(),
  userId: uuid("user_id")
    .notNull()
    .unique()
    .references(() => users.id, { onDelete: "cascade" }),
  nationality: varchar({ length: 50 }),
  hasGreenPassport: boolean("has_green_passport"),
  // Legacy plaintext, cleared by the backfill and dropped by the second
  // migration (AKK-809). Never read it outside the passport-number lib.
  passportNumber: varchar("passport_number", { length: 50 }),
  // AES-256-GCM blob (version, key id, nonce, tag, ciphertext); see
  // src/lib/passport-number.ts. Never returned by the API.
  passportNumberEnc: bytea("passport_number_enc"),
  passportNumberLast4: varchar("passport_number_last4", { length: 4 }),
  currentEducationLevel: educationLevelEnum("current_education_level"),
  lastGraduatedEducationLevel: educationLevelEnum(
    "last_graduated_education_level",
  ),
  currentSchool: varchar("current_school", { length: 200 }),
  currentFieldOfStudy: text("current_field_of_study"),
  graduationYear: integer("graduation_year"),
  gpa: numeric({ precision: 4, scale: 2 }),
  targetPrograms: jsonb("target_programs")
    .$type<TargetProgram[]>()
    .notNull()
    .default([]),
  targetEducationLevel: educationLevelEnum("target_education_level"),
  preferedStartDate: date("prefered_start_date"),
  financeSource: text("finance_source"),
  budgetRange: varchar("budget_range", { length: 50 }),
  appliedVisaBefore: boolean("applied_visa_before"),
  currentlyInVisaProcess: boolean("currently_in_visa_process"),
  passportValidity: date("passport_validity"),
  schengenEntry: boolean("schengen_entry"),
  lastSchengenEntryDate: date("last_schengen_entry_date"),
  schengen90DaysUsed: boolean("schengen_90_days_used"),
  previousAbroadExperience: text("previous_abroad_experience"),
  visaRejectionReason: text("visa_rejection_reason"),
  countryOfResidence: text("country_of_residence"),
  cityOfResidence: text("city_of_residence"),
  additionalInfo: text("additional_info"),
  isDataProcessingAccepted: boolean("is_data_processing_accepted"),
  // --- CV sections (validated JSONB, like targetPrograms) ---
  educations: jsonb("educations").$type<Education[]>().notNull().default([]),
  experiences: jsonb("experiences").$type<Experience[]>().notNull().default([]),
  skills: jsonb("skills").$type<Skill[]>().notNull().default([]),
  certificates: jsonb("certificates")
    .$type<Certificate[]>()
    .notNull()
    .default([]),
  references: jsonb("references").$type<Reference[]>().notNull().default([]),
  // --- Single CV fields ---
  maritalStatus: maritalStatusEnum("marital_status"),
  driversLicense: varchar("drivers_license", { length: 50 }),
  linkedin: text("linkedin"),
  github: text("github"),
  portfolio: text("portfolio"),
  // --- Retention (AKK-813) ---
  // Set when a consultant/admin closes the case (or the inactivity rule does,
  // then caseClosedBy is null). The purge clock starts here; without it a
  // student is never purged.
  caseClosedAt: timestamp("case_closed_at", { withTimezone: true }),
  caseClosedBy: uuid("case_closed_by").references(() => users.id, {
    onDelete: "set null",
  }),
  // A legal hold: no purge before this time, whatever the settings say.
  retentionHoldUntil: timestamp("retention_hold_until", {
    withTimezone: true,
  }),
  // Documents were purged; the case can no longer be reopened.
  documentsPurgedAt: timestamp("documents_purged_at", { withTimezone: true }),
  // Inactivity rule: the consultant was told this student has been silent.
  inactivityNotifiedAt: timestamp("inactivity_notified_at", {
    withTimezone: true,
  }),
  // The consultant said "keep this case open"; counts as activity.
  keptOpenAt: timestamp("kept_open_at", { withTimezone: true }),
  ...timestamps,
});

export const studentProfilesRelations = relations(
  studentProfilesTable,
  ({ one, many }) => ({
    user: one(users, {
      fields: [studentProfilesTable.userId],
      references: [users.id],
    }),
    targetCountries: many(studentTargetCountriesTable),
    languages: many(studentLanguagesTable),
  }),
);

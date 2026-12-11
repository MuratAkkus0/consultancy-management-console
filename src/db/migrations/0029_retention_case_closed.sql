CREATE TABLE "retention_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"kind" text NOT NULL,
	"actor_id" uuid,
	"payload" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "retention_settings" (
	"id" boolean PRIMARY KEY DEFAULT true NOT NULL,
	"documents_after_case_closed_days" integer,
	"account_data_after_case_closed_days" integer,
	"inactivity_months" integer,
	"first_run_at" timestamp with time zone,
	"updated_by" uuid,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "retention_settings_singleton" CHECK ("retention_settings"."id" = true),
	CONSTRAINT "retention_settings_documents_days_range" CHECK ("retention_settings"."documents_after_case_closed_days" IS NULL OR "retention_settings"."documents_after_case_closed_days" BETWEEN 30 AND 730),
	CONSTRAINT "retention_settings_account_days_range" CHECK ("retention_settings"."account_data_after_case_closed_days" IS NULL OR "retention_settings"."account_data_after_case_closed_days" BETWEEN 30 AND 3650),
	CONSTRAINT "retention_settings_inactivity_range" CHECK ("retention_settings"."inactivity_months" IS NULL OR "retention_settings"."inactivity_months" BETWEEN 6 AND 120)
);
--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "case_closed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "case_closed_by" uuid;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "retention_hold_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "documents_purged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "inactivity_notified_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD COLUMN "kept_open_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "student_profiles" ADD CONSTRAINT "student_profiles_case_closed_by_users_id_fk" FOREIGN KEY ("case_closed_by") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;
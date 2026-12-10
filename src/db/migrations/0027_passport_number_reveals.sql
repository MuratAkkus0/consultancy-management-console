CREATE TABLE "passport_number_reveals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"actor_id" uuid NOT NULL,
	"actor_role" text NOT NULL,
	"subject_id" uuid NOT NULL,
	"request_id" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE INDEX "passport_number_reveals_subject_idx" ON "passport_number_reveals" USING btree ("subject_id","created_at");--> statement-breakpoint
CREATE INDEX "passport_number_reveals_created_idx" ON "passport_number_reveals" USING btree ("created_at");
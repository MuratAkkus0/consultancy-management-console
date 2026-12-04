CREATE TYPE "public"."invoice_file_recovery_reason" AS ENUM('integrity_failed', 'missing');--> statement-breakpoint
CREATE TYPE "public"."invoice_file_recovery_status" AS ENUM('pending', 'confirmed');--> statement-breakpoint
CREATE TABLE "invoice_file_recoveries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"invoice_id" uuid NOT NULL,
	"status" "invoice_file_recovery_status" DEFAULT 'pending' NOT NULL,
	"reason" "invoice_file_recovery_reason" NOT NULL,
	"old_file_key" text NOT NULL,
	"old_etag" text,
	"new_file_key" text NOT NULL,
	"new_etag" text,
	"file_name" varchar(255) NOT NULL,
	"mime_type" text NOT NULL,
	"size_bytes" integer NOT NULL,
	"actor_id" uuid NOT NULL,
	"confirmed_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	CONSTRAINT "invoice_file_recoveries_new_file_key_unique" UNIQUE("new_file_key")
);
--> statement-breakpoint
ALTER TABLE "invoice_file_recoveries" ADD CONSTRAINT "invoice_file_recoveries_invoice_id_invoices_id_fk" FOREIGN KEY ("invoice_id") REFERENCES "public"."invoices"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_file_recoveries" ADD CONSTRAINT "invoice_file_recoveries_actor_id_users_id_fk" FOREIGN KEY ("actor_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "invoice_file_recoveries" ADD CONSTRAINT "invoice_file_recoveries_confirmed_by_id_users_id_fk" FOREIGN KEY ("confirmed_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "invoice_file_recoveries_invoice_id_idx" ON "invoice_file_recoveries" USING btree ("invoice_id");
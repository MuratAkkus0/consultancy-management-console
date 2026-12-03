ALTER TABLE "invoices" ADD COLUMN "stored_etag" text;--> statement-breakpoint
ALTER TABLE "invoices" ADD COLUMN "integrity_failed_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "stored_etag" text;--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "integrity_failed_at" timestamp with time zone;
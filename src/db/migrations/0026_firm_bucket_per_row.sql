ALTER TABLE "documents" ADD COLUMN "bucket" text;--> statement-breakpoint
ALTER TABLE "s3_deletion_queues" ADD COLUMN "bucket" text;--> statement-breakpoint
ALTER TABLE "s3_deletion_queues" ADD COLUMN "blocked_reason" text;
ALTER TABLE "s3_deletion_queues" DROP CONSTRAINT "s3_deletion_queues_object_key_unique";--> statement-breakpoint
ALTER TABLE "documents" ADD COLUMN "bucket" text;--> statement-breakpoint
ALTER TABLE "s3_deletion_queues" ADD COLUMN "bucket" text;--> statement-breakpoint
ALTER TABLE "s3_deletion_queues" ADD COLUMN "blocked_reason" text;--> statement-breakpoint
ALTER TABLE "s3_deletion_queues" ADD CONSTRAINT "s3_deletion_queues_object_key_bucket_unique" UNIQUE NULLS NOT DISTINCT("object_key","bucket");
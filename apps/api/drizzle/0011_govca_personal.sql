ALTER TYPE "public"."document_status" ADD VALUE 'AWAITING_SIGNATURES' BEFORE 'DECLINED';--> statement-breakpoint
ALTER TABLE "recipients" ADD COLUMN "govca_requested_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "recipients" ADD COLUMN "govca_signed_at" timestamp (3) with time zone;--> statement-breakpoint
ALTER TABLE "recipients" ADD COLUMN "govca_waived_at" timestamp (3) with time zone;
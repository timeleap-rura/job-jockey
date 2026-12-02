ALTER TABLE "schedules" ADD COLUMN "activation" jsonb;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "active_until" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "activated_by" text;
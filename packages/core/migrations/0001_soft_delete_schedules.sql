DROP INDEX "schedules_target_name_uq";--> statement-breakpoint
DROP INDEX "schedules_scheduler_name_uq";--> statement-breakpoint
ALTER TABLE "schedules" ADD COLUMN "deleted_at" timestamp with time zone;--> statement-breakpoint
CREATE UNIQUE INDEX "schedules_target_name_active_uq" ON "schedules" USING btree ("target_type","target_id","name") WHERE "schedules"."deleted_at" is null;--> statement-breakpoint
CREATE UNIQUE INDEX "schedules_scheduler_name_active_uq" ON "schedules" USING btree ("scheduler_name") WHERE "schedules"."deleted_at" is null;
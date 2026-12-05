ALTER TABLE "code_attempts" ADD COLUMN "notice_version" integer;--> statement-breakpoint
ALTER TABLE "code_attempts" ADD COLUMN "notice_mode" text;--> statement-breakpoint
ALTER TABLE "code_attempts" ADD COLUMN "open_seen_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "data_deletions_session_ids_idx" ON "data_deletions" USING gin ("session_ids");
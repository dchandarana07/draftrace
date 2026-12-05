ALTER TABLE "assignments" ADD COLUMN "mode" text;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "questions" jsonb;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "time_limit_min" integer;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "word_target" integer;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "blind" boolean DEFAULT false NOT NULL;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "entry_token" text;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "client_seq" bigint;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "deadline_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "submissions" ADD COLUMN "auto_submitted" boolean DEFAULT false NOT NULL;--> statement-breakpoint
CREATE UNIQUE INDEX "events_session_seq_uniq" ON "events" USING btree ("session_id","client_seq");--> statement-breakpoint
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_entry_token_unique" UNIQUE("entry_token");
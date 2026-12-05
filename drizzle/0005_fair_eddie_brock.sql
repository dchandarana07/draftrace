CREATE TABLE "session_metrics" (
	"session_id" uuid PRIMARY KEY NOT NULL,
	"assignment_id" uuid,
	"user_id" uuid,
	"active_ms" integer DEFAULT 0 NOT NULL,
	"elapsed_ms" bigint DEFAULT 0 NOT NULL,
	"typed_chars" integer DEFAULT 0 NOT NULL,
	"paste_chars" integer DEFAULT 0 NOT NULL,
	"total_chars" integer DEFAULT 0 NOT NULL,
	"typed_words" integer DEFAULT 0 NOT NULL,
	"paste_pct" real DEFAULT 0 NOT NULL,
	"revisions" integer DEFAULT 0 NOT NULL,
	"sittings" integer DEFAULT 1 NOT NULL,
	"wpm" integer DEFAULT 0 NOT NULL,
	"submitted" timestamp with time zone,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "session_metrics" ADD CONSTRAINT "session_metrics_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "session_metrics_assignment_idx" ON "session_metrics" USING btree ("assignment_id");
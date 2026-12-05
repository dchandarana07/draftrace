CREATE TABLE "session_category_metrics" (
	"session_id" uuid NOT NULL,
	"assignment_id" uuid,
	"user_id" uuid,
	"category" text NOT NULL,
	"chars" integer DEFAULT 0 NOT NULL,
	"words" integer DEFAULT 0 NOT NULL,
	"sentences" integer DEFAULT 0 NOT NULL,
	"deleted_chars" integer DEFAULT 0 NOT NULL,
	"pct" real DEFAULT 0 NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "session_category_metrics_session_id_category_pk" PRIMARY KEY("session_id","category")
);
--> statement-breakpoint
ALTER TABLE "session_category_metrics" ADD CONSTRAINT "session_category_metrics_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "session_category_metrics_assignment_idx" ON "session_category_metrics" USING btree ("assignment_id");--> statement-breakpoint
CREATE INDEX "session_category_metrics_user_idx" ON "session_category_metrics" USING btree ("user_id");
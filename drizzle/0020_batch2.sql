CREATE TABLE "course_memberships" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"context_id" text NOT NULL,
	"canvas_course_id" bigint,
	"role" text NOT NULL,
	"last_launch_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "data_deletions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"at" timestamp with time zone DEFAULT now() NOT NULL,
	"actor_id" uuid NOT NULL,
	"actor_handle" text NOT NULL,
	"scope" text NOT NULL,
	"assignment_id" uuid,
	"session_ids" jsonb NOT NULL,
	"sessions" integer NOT NULL,
	"users" integer NOT NULL
);
--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "ai_level" text DEFAULT 'coach' NOT NULL;--> statement-breakpoint
ALTER TABLE "chat_messages" ADD COLUMN "ai_level" text;--> statement-breakpoint
ALTER TABLE "session_category_metrics" ADD COLUMN "engine_version" integer DEFAULT 1 NOT NULL;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "notice_version" integer;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "notice_mode" text;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "notice_variant" text;--> statement-breakpoint
ALTER TABLE "sessions" ADD COLUMN "ai_condition" text;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "notice_version_acked" integer;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "notice_acked_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "session_epoch" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "cookies_versioned_at" timestamp with time zone DEFAULT now() NOT NULL;--> statement-breakpoint
ALTER TABLE "course_memberships" ADD CONSTRAINT "course_memberships_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "course_memberships_user_context_uniq" ON "course_memberships" USING btree ("user_id","context_id");--> statement-breakpoint
CREATE INDEX "course_memberships_context_idx" ON "course_memberships" USING btree ("context_id");--> statement-breakpoint
CREATE INDEX "course_memberships_canvas_course_idx" ON "course_memberships" USING btree ("canvas_course_id");
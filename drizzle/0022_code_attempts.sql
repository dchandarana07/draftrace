CREATE TABLE "code_attempts" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"assignment_id" uuid NOT NULL,
	"user_id" uuid NOT NULL,
	"started_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"submitted_at" timestamp with time zone,
	"deadline_at" timestamp with time zone,
	"starter" jsonb NOT NULL,
	"files" jsonb NOT NULL,
	"last_seq" bigint DEFAULT 0 NOT NULL,
	"chain" text DEFAULT '' NOT NULL,
	"writer" text,
	"refused_through_seq" bigint,
	"first_refused_at" timestamp with time zone,
	"last_refused_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "code_configs" (
	"assignment_id" uuid PRIMARY KEY NOT NULL,
	"language" text NOT NULL,
	"entry" text NOT NULL,
	"starter" jsonb NOT NULL,
	"tests" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"settings" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "code_events" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"attempt_id" uuid NOT NULL,
	"seq" bigint NOT NULL,
	"type" text NOT NULL,
	"ts" bigint NOT NULL,
	"data" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "code_runs" (
	"id" bigserial PRIMARY KEY NOT NULL,
	"attempt_id" uuid NOT NULL,
	"run_id" text NOT NULL,
	"output" jsonb NOT NULL,
	"received_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "code_submissions" (
	"attempt_id" uuid PRIMARY KEY NOT NULL,
	"files" jsonb NOT NULL,
	"reflection" text,
	"auto_submitted" boolean DEFAULT false NOT NULL,
	"summary" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "browser_lineage" uuid;--> statement-breakpoint
ALTER TABLE "code_attempts" ADD CONSTRAINT "code_attempts_assignment_id_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."assignments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_attempts" ADD CONSTRAINT "code_attempts_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_configs" ADD CONSTRAINT "code_configs_assignment_id_assignments_id_fk" FOREIGN KEY ("assignment_id") REFERENCES "public"."assignments"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_events" ADD CONSTRAINT "code_events_attempt_id_code_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."code_attempts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_runs" ADD CONSTRAINT "code_runs_attempt_id_code_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."code_attempts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "code_submissions" ADD CONSTRAINT "code_submissions_attempt_id_code_attempts_id_fk" FOREIGN KEY ("attempt_id") REFERENCES "public"."code_attempts"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "code_attempts_assignment_idx" ON "code_attempts" USING btree ("assignment_id");--> statement-breakpoint
CREATE INDEX "code_attempts_user_idx" ON "code_attempts" USING btree ("user_id");--> statement-breakpoint
CREATE INDEX "code_attempts_deadline_idx" ON "code_attempts" USING btree ("deadline_at");--> statement-breakpoint
CREATE UNIQUE INDEX "code_events_attempt_seq_idx" ON "code_events" USING btree ("attempt_id","seq");--> statement-breakpoint
CREATE UNIQUE INDEX "code_runs_attempt_run_idx" ON "code_runs" USING btree ("attempt_id","run_id");--> statement-breakpoint
CREATE INDEX "sessions_assignment_idx" ON "sessions" USING btree ("assignment_id");
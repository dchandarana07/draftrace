CREATE TABLE "sources" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"session_id" uuid NOT NULL,
	"paste_ts" bigint,
	"source_type" text NOT NULL,
	"title" text,
	"authors" text,
	"url" text,
	"locator" text,
	"published_at" text,
	"note" text,
	"accessed_at" timestamp with time zone DEFAULT now() NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "pasted_text_len" integer;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "detection_score" real;--> statement-breakpoint
ALTER TABLE "events" ADD COLUMN "detection_payload" jsonb;--> statement-breakpoint
ALTER TABLE "sources" ADD CONSTRAINT "sources_session_id_sessions_id_fk" FOREIGN KEY ("session_id") REFERENCES "public"."sessions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "sources_session_idx" ON "sources" USING btree ("session_id");--> statement-breakpoint
CREATE INDEX "sources_session_paste_idx" ON "sources" USING btree ("session_id","paste_ts");
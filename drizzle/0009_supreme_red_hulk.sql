ALTER TABLE "assignments" ADD COLUMN "canvas_assignment_id" bigint;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "canvas_course_id" bigint;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "due_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "published" text;--> statement-breakpoint
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_canvas_assignment_id_unique" UNIQUE("canvas_assignment_id");
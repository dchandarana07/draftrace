ALTER TABLE "assignments" ADD COLUMN "lti_resource_link_id" text;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "lti_context_id" text;--> statement-breakpoint
ALTER TABLE "assignments" ADD CONSTRAINT "assignments_lti_resource_link_id_unique" UNIQUE("lti_resource_link_id");
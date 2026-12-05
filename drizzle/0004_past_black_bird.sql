ALTER TABLE "users" ADD COLUMN "lti_user_id" text;--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_lti_user_id_unique" UNIQUE("lti_user_id");
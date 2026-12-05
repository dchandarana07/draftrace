ALTER TABLE "assignments" ADD COLUMN "unlock_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "assignments" ADD COLUMN "lock_at" timestamp with time zone;
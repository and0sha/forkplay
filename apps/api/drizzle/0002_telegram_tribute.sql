ALTER TYPE "public"."payment_rail" ADD VALUE IF NOT EXISTS 'TELEGRAM_TRIBUTE';
--> statement-breakpoint
ALTER TYPE "public"."transfer_rail" ADD VALUE IF NOT EXISTS 'TELEGRAM_TRIBUTE';
--> statement-breakpoint
ALTER TABLE "creator_profiles" ADD COLUMN IF NOT EXISTS "tribute_url" text;
--> statement-breakpoint
ALTER TABLE "creator_profiles" ADD COLUMN IF NOT EXISTS "tribute_donate_url" text;

ALTER TYPE "public"."upload_scan_status" ADD VALUE IF NOT EXISTS 'SCANNING';
--> statement-breakpoint
ALTER TABLE "subscription_payments"
  ADD COLUMN IF NOT EXISTS "log_index" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "subscription_payments"
  DROP CONSTRAINT IF EXISTS "subscription_payments_tx_hash_unique";
--> statement-breakpoint
ALTER TABLE "subscription_payments"
  DROP CONSTRAINT IF EXISTS "subscription_payments_tx_hash_key";
--> statement-breakpoint
DROP INDEX IF EXISTS "subscription_payments_tx_hash_unique";
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "subscription_payments_tx_log_unique_idx"
  ON "subscription_payments" USING btree ("tx_hash", "log_index")
  WHERE "tx_hash" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "subscriptions"
  ADD COLUMN IF NOT EXISTS "paid_rate_usdc" numeric(20, 6);
--> statement-breakpoint
ALTER TABLE "subscriptions"
  ADD COLUMN IF NOT EXISTS "paid_period_days" integer;
--> statement-breakpoint
UPDATE "subscriptions" s
SET
  "paid_rate_usdc" = COALESCE(s."paid_rate_usdc", s."amount_usdc"),
  "paid_period_days" = COALESCE(s."paid_period_days", pt."billing_period_days", 30)
FROM "project_tiers" pt
WHERE pt."id" = s."tier_id"
  AND (s."paid_rate_usdc" IS NULL OR s."paid_period_days" IS NULL);
--> statement-breakpoint
UPDATE "subscriptions"
SET
  "paid_rate_usdc" = COALESCE("paid_rate_usdc", "amount_usdc"),
  "paid_period_days" = COALESCE("paid_period_days", 30)
WHERE "paid_rate_usdc" IS NULL OR "paid_period_days" IS NULL;
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "custodial_obligations" (
  "id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
  "transfer_id" uuid NOT NULL REFERENCES "public"."crypto_transfers"("id") ON DELETE cascade,
  "project_id" uuid REFERENCES "public"."projects"("id") ON DELETE set null,
  "beneficiary_user_id" uuid REFERENCES "public"."users"("id") ON DELETE set null,
  "rail" "public"."transfer_rail" NOT NULL,
  "asset" "public"."transfer_asset" NOT NULL,
  "amount" numeric(20, 6) NOT NULL,
  "status" varchar(24) DEFAULT 'ACCRUED' NOT NULL,
  "created_at" timestamp with time zone DEFAULT now() NOT NULL,
  "settled_at" timestamp with time zone,
  CONSTRAINT "custodial_obligations_transfer_id_unique" UNIQUE("transfer_id")
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "custodial_obligations_beneficiary_status_idx"
  ON "custodial_obligations" USING btree ("beneficiary_user_id", "status");
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "custodial_obligations_project_idx"
  ON "custodial_obligations" USING btree ("project_id");

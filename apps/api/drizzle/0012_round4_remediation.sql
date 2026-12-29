ALTER TABLE "donations"
  ADD COLUMN IF NOT EXISTS "log_index" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "donations_tx_log_unique_idx"
  ON "donations" USING btree ("tx_hash", "log_index")
  WHERE "tx_hash" IS NOT NULL;
--> statement-breakpoint
ALTER TABLE "bounty_contributions"
  ADD COLUMN IF NOT EXISTS "log_index" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "bounty_contributions_tx_log_unique_idx"
  ON "bounty_contributions" USING btree ("tx_hash", "log_index")
  WHERE "tx_hash" IS NOT NULL;

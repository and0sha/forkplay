ALTER TABLE "projects"
  ADD COLUMN IF NOT EXISTS "retention_d30" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "split_ledger_recipient_user_created_idx"
  ON "split_ledger_entries" USING btree ("recipient_user_id", "created_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "split_ledger_project_created_idx"
  ON "split_ledger_entries" USING btree ("project_id", "created_at" DESC);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "playtime_sessions_project_verified_started_idx"
  ON "playtime_sessions" USING btree ("project_id", "verified", "started_at");

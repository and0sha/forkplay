ALTER TABLE "notification_channel_configs"
  ADD COLUMN IF NOT EXISTS "verified_at" timestamp with time zone,
  ADD COLUMN IF NOT EXISTS "verification_token_hash" varchar(128),
  ADD COLUMN IF NOT EXISTS "verification_expires_at" timestamp with time zone;

CREATE EXTENSION IF NOT EXISTS pg_trgm;--> statement-breakpoint
CREATE EXTENSION IF NOT EXISTS unaccent;--> statement-breakpoint
CREATE TYPE "public"."interaction_event_type" AS ENUM('VIEW', 'PLAY_START', 'PLAY_HEARTBEAT', 'LIKE', 'BOOKMARK', 'SHARE', 'FORK', 'DONATE', 'SUBSCRIBE', 'SEARCH_CLICK', 'DISMISS');--> statement-breakpoint
CREATE TYPE "public"."transfer_asset" AS ENUM('TON', 'USDT', 'USDC');--> statement-breakpoint
CREATE TYPE "public"."transfer_rail" AS ENUM('TELEGRAM_WALLET_TON', 'TELEGRAM_WALLET_USDT', 'TELEGRAM_WALLET_PAY', 'EVM_USDC_P2P');--> statement-breakpoint
CREATE TYPE "public"."transfer_status" AS ENUM('PENDING', 'CONFIRMED', 'FAILED');--> statement-breakpoint
ALTER TYPE "public"."notification_type" ADD VALUE IF NOT EXISTS 'CRYPTO_TRANSFER_SENT';--> statement-breakpoint
ALTER TYPE "public"."notification_type" ADD VALUE IF NOT EXISTS 'CRYPTO_TRANSFER_RECEIVED';--> statement-breakpoint
CREATE TABLE "crypto_transfers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"sender_id" uuid,
	"recipient_user_id" uuid,
	"project_id" uuid,
	"rail" "transfer_rail" NOT NULL,
	"asset" "transfer_asset" NOT NULL,
	"amount" numeric(20, 6) NOT NULL,
	"sender_address" varchar(128),
	"recipient_address" varchar(128),
	"recipient_telegram_username" varchar(100),
	"memo" varchar(240),
	"tx_hash" varchar(128),
	"external_order_id" varchar(128),
	"payment_link" text,
	"status" "transfer_status" DEFAULT 'PENDING' NOT NULL,
	"metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"confirmed_at" timestamp with time zone,
	CONSTRAINT "crypto_transfers_external_order_id_unique" UNIQUE("external_order_id")
);
--> statement-breakpoint
CREATE TABLE "project_embeddings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"embedding_model" varchar(120) NOT NULL,
	"embedding_dim" integer NOT NULL,
	"embedding_vector" double precision[] NOT NULL,
	"facets_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"search_text" text NOT NULL,
	"content_hash" varchar(64) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_embeddings_project_id_unique" UNIQUE("project_id")
);
--> statement-breakpoint
CREATE TABLE "ton_proof_nonces" (
	"nonce" varchar(64) PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "user_interactions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid,
	"session_key" varchar(128),
	"project_id" uuid NOT NULL,
	"event_type" "interaction_event_type" NOT NULL,
	"weight" double precision DEFAULT 1 NOT NULL,
	"duration_seconds" integer DEFAULT 0 NOT NULL,
	"context_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "telegram_user_id" varchar(64);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "telegram_username" varchar(100);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "ton_wallet_address" varchar(128);--> statement-breakpoint
ALTER TABLE "users" ADD COLUMN "ton_wallet_connected_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "crypto_transfers" ADD CONSTRAINT "crypto_transfers_sender_id_users_id_fk" FOREIGN KEY ("sender_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crypto_transfers" ADD CONSTRAINT "crypto_transfers_recipient_user_id_users_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "crypto_transfers" ADD CONSTRAINT "crypto_transfers_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_embeddings" ADD CONSTRAINT "project_embeddings_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_interactions" ADD CONSTRAINT "user_interactions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "user_interactions" ADD CONSTRAINT "user_interactions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "crypto_transfers_sender_created_idx" ON "crypto_transfers" USING btree ("sender_id","created_at");--> statement-breakpoint
CREATE INDEX "crypto_transfers_recipient_created_idx" ON "crypto_transfers" USING btree ("recipient_user_id","created_at");--> statement-breakpoint
CREATE INDEX "crypto_transfers_status_created_idx" ON "crypto_transfers" USING btree ("status","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "crypto_transfers_rail_tx_hash_unique_idx" ON "crypto_transfers" USING btree ("rail","tx_hash") WHERE "crypto_transfers"."tx_hash" IS NOT NULL;--> statement-breakpoint
CREATE INDEX "project_embeddings_search_en_gin_idx" ON "project_embeddings" USING gin (to_tsvector('english', "search_text"));--> statement-breakpoint
CREATE INDEX "project_embeddings_search_ru_gin_idx" ON "project_embeddings" USING gin (to_tsvector('russian', "search_text"));--> statement-breakpoint
CREATE INDEX "project_embeddings_search_trgm_gin_idx" ON "project_embeddings" USING gin ("search_text" gin_trgm_ops);--> statement-breakpoint
CREATE INDEX "ton_proof_nonces_expires_idx" ON "ton_proof_nonces" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "user_interactions_user_created_idx" ON "user_interactions" USING btree ("user_id","created_at");--> statement-breakpoint
CREATE INDEX "user_interactions_session_created_idx" ON "user_interactions" USING btree ("session_key","created_at");--> statement-breakpoint
CREATE INDEX "user_interactions_project_event_idx" ON "user_interactions" USING btree ("project_id","event_type");--> statement-breakpoint
CREATE UNIQUE INDEX "user_interactions_user_toggle_unique_idx" ON "user_interactions" USING btree ("user_id","project_id","event_type") WHERE "user_interactions"."user_id" IS NOT NULL AND "user_interactions"."event_type" IN ('LIKE', 'BOOKMARK', 'DISMISS');--> statement-breakpoint
CREATE UNIQUE INDEX "user_interactions_session_toggle_unique_idx" ON "user_interactions" USING btree ("session_key","project_id","event_type") WHERE "user_interactions"."session_key" IS NOT NULL AND "user_interactions"."event_type" IN ('LIKE', 'BOOKMARK', 'DISMISS');--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_telegram_user_id_unique" UNIQUE("telegram_user_id");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_telegram_username_unique" UNIQUE("telegram_username");--> statement-breakpoint
ALTER TABLE "users" ADD CONSTRAINT "users_ton_wallet_address_unique" UNIQUE("ton_wallet_address");
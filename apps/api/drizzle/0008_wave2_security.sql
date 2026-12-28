ALTER TABLE "users"
  ADD COLUMN IF NOT EXISTS "token_version" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "subscription_payments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"subscription_id" uuid NOT NULL REFERENCES "public"."subscriptions"("id") ON DELETE cascade,
	"project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"tier_id" uuid NOT NULL REFERENCES "public"."project_tiers"("id") ON DELETE cascade,
	"subscriber_id" uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE cascade,
	"payment_rail" varchar(32) NOT NULL,
	"amount_usdc" numeric(18, 6) NOT NULL,
	"curator_ref_id" uuid REFERENCES "public"."users"("id") ON DELETE set null,
	"tx_hash" varchar(128),
	"external_payment_id" varchar(128),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "subscription_payments_tx_hash_unique" UNIQUE("tx_hash"),
	CONSTRAINT "subscription_payments_external_payment_id_unique" UNIQUE("external_payment_id")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "subscription_payments_project_idx" ON "subscription_payments" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "subscription_payments_subscriber_idx" ON "subscription_payments" USING btree ("subscriber_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "subscription_payments_curator_ref_idx" ON "subscription_payments" USING btree ("curator_ref_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "subscription_payments_created_idx" ON "subscription_payments" USING btree ("created_at");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "pending_split_attachments" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"dispute_id" uuid REFERENCES "public"."disputes"("id") ON DELETE set null,
	"child_project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"parent_project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"on_chain_child_id" varchar(66) NOT NULL,
	"on_chain_parent_id" varchar(66) NOT NULL,
	"upstream_bps" integer NOT NULL,
	"execute_after" timestamp with time zone NOT NULL,
	"schedule_tx_hash" varchar(128),
	"execute_tx_hash" varchar(128),
	"status" varchar(32) DEFAULT 'SCHEDULED' NOT NULL,
	"last_error" text,
	"executed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pending_split_attachments_status_execute_after_idx" ON "pending_split_attachments" USING btree ("status","execute_after");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "pending_split_attachments_child_idx" ON "pending_split_attachments" USING btree ("child_project_id");

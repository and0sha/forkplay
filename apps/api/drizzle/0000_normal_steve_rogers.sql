CREATE TYPE "public"."asset_kind" AS ENUM('BUILD_BINARY', 'ASSET_PACK', 'SOURCE_ARCHIVE', 'DEV_BRANCH');--> statement-breakpoint
CREATE TYPE "public"."bounty_status" AS ENUM('OPEN', 'PENDING_SETTLEMENT', 'CLAIMED', 'REFUNDABLE', 'CANCELLED', 'EXPIRED');--> statement-breakpoint
CREATE TYPE "public"."ci_status" AS ENUM('PENDING', 'PASSING', 'FAILING');--> statement-breakpoint
CREATE TYPE "public"."curation_status" AS ENUM('ACTIVE', 'UNBONDING', 'UNSTAKED', 'SLASHED');--> statement-breakpoint
CREATE TYPE "public"."delivery_status" AS ENUM('PENDING', 'DELIVERED', 'FAILED');--> statement-breakpoint
CREATE TYPE "public"."discovery_status" AS ENUM('DRAFT', 'PENDING_BOND', 'PUBLIC', 'SUSPECTED_PARASITE', 'FROZEN', 'BANNED');--> statement-breakpoint
CREATE TYPE "public"."dispute_status" AS ENUM('OPEN', 'UNDER_REVIEW', 'RESOLVED_PARASITE', 'RESOLVED_ATTACH_SPLIT', 'DISMISSED');--> statement-breakpoint
CREATE TYPE "public"."fork_type" AS ENUM('MOD', 'PLUGIN', 'TOTAL_CONVERSION', 'FORK');--> statement-breakpoint
CREATE TYPE "public"."lineage_badge" AS ENUM('NONE', 'VERIFIED_LINEAGE', 'OFFICIAL_FORK', 'SPLIT_COMPLIANT');--> statement-breakpoint
CREATE TYPE "public"."listing_bond_status" AS ENUM('NONE', 'BONDED', 'VOUCHED', 'RELEASED', 'SLASHED');--> statement-breakpoint
CREATE TYPE "public"."malware_report_category" AS ENUM('MALWARE', 'BROKEN_DOWNLOAD');--> statement-breakpoint
CREATE TYPE "public"."malware_report_status" AS ENUM('OPEN', 'CONFIRMED', 'DISMISSED');--> statement-breakpoint
CREATE TYPE "public"."notification_channel" AS ENUM('IN_APP', 'WEBHOOK', 'TELEGRAM', 'EMAIL');--> statement-breakpoint
CREATE TYPE "public"."notification_type" AS ENUM('GITHUB_FORK_CREATED', 'FORK_REGISTERED', 'BOUNTY_PR_OPENED', 'BOUNTY_PR_MERGED', 'SUBSCRIPTION_CREATED', 'PARASITE_ALERT', 'RELEASE_UNLOCKED', 'MALWARE_FREEZE', 'DISPUTE_RESOLVED');--> statement-breakpoint
CREATE TYPE "public"."patron_access_status" AS ENUM('PENDING', 'APPROVED', 'REVOKED');--> statement-breakpoint
CREATE TYPE "public"."payment_rail" AS ENUM('USDC_ONCHAIN', 'FIAT_ADAPTER');--> statement-breakpoint
CREATE TYPE "public"."payment_status" AS ENUM('PENDING', 'CONFIRMED', 'FAILED');--> statement-breakpoint
CREATE TYPE "public"."proposal_status" AS ENUM('OPEN', 'PLANNED', 'IN_PROGRESS', 'SHIPPED', 'CLOSED');--> statement-breakpoint
CREATE TYPE "public"."provenance_verdict" AS ENUM('CLEAN', 'SUSPECTED_PARASITE', 'CONFIRMED_PARASITE', 'RESOLVED_SPLIT');--> statement-breakpoint
CREATE TYPE "public"."split_role" AS ENUM('CREATOR', 'UPSTREAM', 'CURATOR_POOL');--> statement-breakpoint
CREATE TYPE "public"."submission_status" AS ENUM('PENDING', 'MERGED_PAID', 'REJECTED');--> statement-breakpoint
CREATE TYPE "public"."subscription_status" AS ENUM('ACTIVE', 'EXPIRED', 'CANCELLED');--> statement-breakpoint
CREATE TYPE "public"."trust_tier" AS ENUM('TRUSTED_OFFICIAL', 'COMMUNITY_VERIFIED', 'UNVERIFIED_WARNING', 'BLOCKED');--> statement-breakpoint
CREATE TYPE "public"."unlock_condition_type" AS ENUM('NONE', 'TIME', 'FUNDING_GOAL');--> statement-breakpoint
CREATE TYPE "public"."unlock_status" AS ENUM('GATED', 'PUBLIC_FORKABLE');--> statement-breakpoint
CREATE TYPE "public"."voting_mode" AS ENUM('ONE_PATRON_ONE_VOTE', 'TIER_WEIGHTED');--> statement-breakpoint
CREATE TABLE "bounties" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"creator_id" uuid NOT NULL,
	"github_issue_owner" varchar(100) NOT NULL,
	"github_issue_repo" varchar(100) NOT NULL,
	"github_issue_number" integer NOT NULL,
	"title" varchar(200) NOT NULL,
	"description" text NOT NULL,
	"deadline" timestamp with time zone NOT NULL,
	"status" "bounty_status" DEFAULT 'OPEN' NOT NULL,
	"total_escrowed_usdc" numeric(20, 6) DEFAULT '0' NOT NULL,
	"on_chain_bounty_id" varchar(66),
	"winning_submission_id" uuid,
	"payout_tx_hash" varchar(66),
	"executable_at" timestamp with time zone,
	"claim_signature_json" jsonb,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "bounties_on_chain_bounty_id_unique" UNIQUE("on_chain_bounty_id")
);
--> statement-breakpoint
CREATE TABLE "bounty_contributions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bounty_id" uuid NOT NULL,
	"contributor_id" uuid,
	"contributor_wallet" varchar(42) NOT NULL,
	"amount_usdc" numeric(20, 6) NOT NULL,
	"tx_hash" varchar(66),
	"refunded" boolean DEFAULT false NOT NULL,
	"refund_tx_hash" varchar(66),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bounty_submissions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"bounty_id" uuid NOT NULL,
	"submitter_id" uuid,
	"pr_number" integer NOT NULL,
	"pr_url" text NOT NULL,
	"pr_author_wallet" varchar(42) NOT NULL,
	"signature" text NOT NULL,
	"ci_status" "ci_status" DEFAULT 'PENDING' NOT NULL,
	"ai_agent_assisted" boolean DEFAULT false NOT NULL,
	"agent_metadata_json" jsonb,
	"co_authors_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"status" "submission_status" DEFAULT 'PENDING' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "creator_profiles" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"bio" text DEFAULT '' NOT NULL,
	"website_url" text,
	"github_org" varchar(120),
	"payout_address" varchar(42) NOT NULL,
	"banner_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "creator_profiles_user_id_unique" UNIQUE("user_id")
);
--> statement-breakpoint
CREATE TABLE "curation_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"list_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"curator_id" uuid NOT NULL,
	"note" text,
	"stake_amount_usdc" numeric(20, 6) DEFAULT '0' NOT NULL,
	"on_chain_stake_id" varchar(66),
	"curator_split_bps" integer DEFAULT 200 NOT NULL,
	"status" "curation_status" DEFAULT 'ACTIVE' NOT NULL,
	"unbonding_ends_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "curation_entries_on_chain_stake_id_unique" UNIQUE("on_chain_stake_id")
);
--> statement-breakpoint
CREATE TABLE "curation_lists" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"curator_id" uuid NOT NULL,
	"slug" varchar(100) NOT NULL,
	"title" varchar(160) NOT NULL,
	"description" text NOT NULL,
	"is_public" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "curation_lists_slug_unique" UNIQUE("slug")
);
--> statement-breakpoint
CREATE TABLE "disputes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"reporter_id" uuid NOT NULL,
	"provenance_report_id" uuid,
	"reason" text NOT NULL,
	"evidence_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"status" "dispute_status" DEFAULT 'OPEN' NOT NULL,
	"resolution" text,
	"resolved_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "donations" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"donor_id" uuid,
	"donor_wallet" varchar(42),
	"payment_rail" "payment_rail" NOT NULL,
	"amount_usdc" numeric(20, 6) NOT NULL,
	"fiat_currency" varchar(10),
	"fiat_amount_minor" integer,
	"external_payment_id" varchar(128),
	"tx_hash" varchar(66),
	"curator_ref_id" uuid,
	"status" "payment_status" DEFAULT 'PENDING' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "donations_external_payment_id_unique" UNIQUE("external_payment_id")
);
--> statement-breakpoint
CREATE TABLE "feature_proposals" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"author_id" uuid NOT NULL,
	"title" varchar(160) NOT NULL,
	"description" text NOT NULL,
	"voting_mode" "voting_mode" DEFAULT 'ONE_PATRON_ONE_VOTE' NOT NULL,
	"status" "proposal_status" DEFAULT 'OPEN' NOT NULL,
	"total_votes_weight" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "feature_votes" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"proposal_id" uuid NOT NULL,
	"voter_id" uuid NOT NULL,
	"weight" integer DEFAULT 1 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "fork_edges" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"parent_project_id" uuid NOT NULL,
	"child_project_id" uuid NOT NULL,
	"fork_type" "fork_type" NOT NULL,
	"verified_lineage" boolean DEFAULT false NOT NULL,
	"badge" "lineage_badge" DEFAULT 'NONE' NOT NULL,
	"upstream_bps" integer NOT NULL,
	"github_fork_verified" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fork_edges_child_project_id_unique" UNIQUE("child_project_id"),
	CONSTRAINT "fork_edges_no_self_loop" CHECK ("fork_edges"."parent_project_id" <> "fork_edges"."child_project_id")
);
--> statement-breakpoint
CREATE TABLE "indexed_events" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"chain_id" integer NOT NULL,
	"contract_address" varchar(42) NOT NULL,
	"event_name" varchar(100) NOT NULL,
	"tx_hash" varchar(66) NOT NULL,
	"log_index" integer NOT NULL,
	"block_number" bigint NOT NULL,
	"payload_json" jsonb NOT NULL,
	"processed_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "malware_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"asset_id" uuid,
	"reporter_id" uuid NOT NULL,
	"category" "malware_report_category" DEFAULT 'MALWARE' NOT NULL,
	"reason" text NOT NULL,
	"evidence_url" text,
	"status" "malware_report_status" DEFAULT 'OPEN' NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"resolved_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "notification_channel_configs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"channel" "notification_channel" NOT NULL,
	"endpoint_or_target" text NOT NULL,
	"secret_or_token" text,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "notifications" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"project_id" uuid,
	"type" "notification_type" NOT NULL,
	"title" varchar(200) NOT NULL,
	"body" text NOT NULL,
	"payload_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"channel" "notification_channel" DEFAULT 'IN_APP' NOT NULL,
	"delivery_status" "delivery_status" DEFAULT 'DELIVERED' NOT NULL,
	"is_read" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "on_chain_cursors" (
	"id" varchar(64) PRIMARY KEY NOT NULL,
	"chain_id" integer NOT NULL,
	"last_processed_block" bigint NOT NULL,
	"block_hash" varchar(66),
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "patron_access_requests" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"patron_id" uuid NOT NULL,
	"github_username" varchar(100) NOT NULL,
	"status" "patron_access_status" DEFAULT 'PENDING' NOT NULL,
	"reviewed_by_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "playtime_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid,
	"session_token" varchar(128) NOT NULL,
	"project_id" uuid NOT NULL,
	"ip_hash" varchar(64),
	"client_version" varchar(64),
	"started_at" timestamp with time zone NOT NULL,
	"last_heartbeat_at" timestamp with time zone NOT NULL,
	"duration_seconds" integer DEFAULT 0 NOT NULL,
	"heartbeat_count" integer DEFAULT 0 NOT NULL,
	"sybil_score" double precision DEFAULT 0 NOT NULL,
	"verified" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "playtime_sessions_session_token_unique" UNIQUE("session_token")
);
--> statement-breakpoint
CREATE TABLE "processed_webhook_deliveries" (
	"delivery_id" varchar(128) PRIMARY KEY NOT NULL,
	"event_name" varchar(64) NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_fingerprints" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"simhash64" varchar(16) NOT NULL,
	"band0" varchar(8),
	"band1" varchar(8),
	"band2" varchar(8),
	"band3" varchar(8),
	"winnowing_hashes_json" jsonb NOT NULL,
	"file_count" integer NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_fingerprints_project_id_unique" UNIQUE("project_id")
);
--> statement-breakpoint
CREATE TABLE "project_tiers" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"name" varchar(100) NOT NULL,
	"description" text NOT NULL,
	"price_usdc" numeric(20, 6) NOT NULL,
	"billing_period_days" integer DEFAULT 30 NOT NULL,
	"vote_weight" integer DEFAULT 1 NOT NULL,
	"grants_private_branch" boolean DEFAULT true NOT NULL,
	"grants_gated_builds" boolean DEFAULT true NOT NULL,
	"sort_order" integer DEFAULT 0 NOT NULL,
	"is_active" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "project_vouches" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"voucher_id" uuid NOT NULL,
	"comment" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "projects" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"creator_id" uuid NOT NULL,
	"slug" varchar(100) NOT NULL,
	"title" varchar(160) NOT NULL,
	"description" text NOT NULL,
	"engine" varchar(80) NOT NULL,
	"language" varchar(80) NOT NULL,
	"build_from_scratch" boolean DEFAULT false NOT NULL,
	"genre" varchar(80),
	"github_owner" varchar(100) NOT NULL,
	"github_repo" varchar(100) NOT NULL,
	"github_repo_id" varchar(64),
	"default_branch" varchar(80) DEFAULT 'main' NOT NULL,
	"discovery_status" "discovery_status" DEFAULT 'DRAFT' NOT NULL,
	"listing_bond_status" "listing_bond_status" DEFAULT 'NONE' NOT NULL,
	"time_delayed_enabled" boolean DEFAULT false NOT NULL,
	"default_min_upstream_bps" integer DEFAULT 1000 NOT NULL,
	"forkplay_json" jsonb,
	"discovery_score" double precision DEFAULT 0 NOT NULL,
	"verified_playtime_seconds" integer DEFAULT 0 NOT NULL,
	"retention_d1" double precision DEFAULT 0 NOT NULL,
	"retention_d7" double precision DEFAULT 0 NOT NULL,
	"active_patrons_count" integer DEFAULT 0 NOT NULL,
	"total_raised_usdc" numeric(20, 6) DEFAULT '0' NOT NULL,
	"github_commits_30d" integer DEFAULT 0 NOT NULL,
	"on_chain_project_id" varchar(66),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "projects_slug_unique" UNIQUE("slug"),
	CONSTRAINT "projects_on_chain_project_id_unique" UNIQUE("on_chain_project_id")
);
--> statement-breakpoint
CREATE TABLE "provenance_reports" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"candidate_project_id" uuid NOT NULL,
	"matched_project_id" uuid NOT NULL,
	"jaccard_score" double precision NOT NULL,
	"simhash_distance" integer NOT NULL,
	"matched_file_count" integer NOT NULL,
	"matched_kgrams_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"github_lineage_match" boolean DEFAULT false NOT NULL,
	"verdict" "provenance_verdict" NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "release_assets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"version_tag" varchar(64) NOT NULL,
	"title" varchar(160) NOT NULL,
	"kind" "asset_kind" NOT NULL,
	"url" text NOT NULL,
	"trust_tier" "trust_tier" NOT NULL,
	"sha256" varchar(64),
	"size_bytes" bigint,
	"signature" text,
	"is_gated" boolean DEFAULT false NOT NULL,
	"unlock_condition_type" "unlock_condition_type" DEFAULT 'NONE' NOT NULL,
	"unlock_at" timestamp with time zone,
	"funding_goal_usdc" numeric(20, 6),
	"unlock_status" "unlock_status" DEFAULT 'PUBLIC_FORKABLE' NOT NULL,
	"github_branch" varchar(100),
	"unlocked_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "siwe_nonces" (
	"nonce" varchar(64) PRIMARY KEY NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "slug_reservations" (
	"slug" varchar(100) PRIMARY KEY NOT NULL,
	"user_id" uuid NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "split_configs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"on_chain_split_id" varchar(66),
	"split_hash" varchar(66) NOT NULL,
	"depth" integer NOT NULL,
	"total_bps" integer DEFAULT 10000 NOT NULL,
	"tx_hash" varchar(66),
	"synced_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "split_configs_project_id_unique" UNIQUE("project_id")
);
--> statement-breakpoint
CREATE TABLE "split_ledger_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"payment_type" varchar(32) NOT NULL,
	"payment_id" uuid NOT NULL,
	"project_id" uuid NOT NULL,
	"recipient_address" varchar(42) NOT NULL,
	"recipient_user_id" uuid,
	"role" "split_role" NOT NULL,
	"amount_usdc" numeric(20, 6) NOT NULL,
	"payment_rail" "payment_rail" NOT NULL,
	"tx_hash" varchar(66),
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "split_recipients" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"split_config_id" uuid NOT NULL,
	"recipient_project_id" uuid,
	"recipient_address" varchar(42) NOT NULL,
	"role" "split_role" NOT NULL,
	"bps" integer NOT NULL,
	"depth_from_child" integer NOT NULL
);
--> statement-breakpoint
CREATE TABLE "subscriptions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"tier_id" uuid NOT NULL,
	"subscriber_id" uuid NOT NULL,
	"subscriber_wallet" varchar(42),
	"payment_rail" "payment_rail" NOT NULL,
	"amount_usdc" numeric(20, 6) NOT NULL,
	"curator_ref_id" uuid,
	"tx_hash" varchar(66),
	"external_subscription_id" varchar(128),
	"status" "subscription_status" DEFAULT 'ACTIVE' NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "users" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"wallet_address" varchar(42),
	"github_login" varchar(100),
	"github_id" varchar(64),
	"display_name" varchar(120) NOT NULL,
	"avatar_url" text,
	"reputation_score" integer DEFAULT 20 NOT NULL,
	"is_verified_creator" boolean DEFAULT false NOT NULL,
	"is_verified_curator" boolean DEFAULT false NOT NULL,
	"is_moderator" boolean DEFAULT false NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "users_wallet_address_unique" UNIQUE("wallet_address"),
	CONSTRAINT "users_github_login_unique" UNIQUE("github_login"),
	CONSTRAINT "users_github_id_unique" UNIQUE("github_id")
);
--> statement-breakpoint
ALTER TABLE "bounties" ADD CONSTRAINT "bounties_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bounties" ADD CONSTRAINT "bounties_creator_id_users_id_fk" FOREIGN KEY ("creator_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bounty_contributions" ADD CONSTRAINT "bounty_contributions_bounty_id_bounties_id_fk" FOREIGN KEY ("bounty_id") REFERENCES "public"."bounties"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bounty_contributions" ADD CONSTRAINT "bounty_contributions_contributor_id_users_id_fk" FOREIGN KEY ("contributor_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bounty_submissions" ADD CONSTRAINT "bounty_submissions_bounty_id_bounties_id_fk" FOREIGN KEY ("bounty_id") REFERENCES "public"."bounties"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "bounty_submissions" ADD CONSTRAINT "bounty_submissions_submitter_id_users_id_fk" FOREIGN KEY ("submitter_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "creator_profiles" ADD CONSTRAINT "creator_profiles_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "curation_entries" ADD CONSTRAINT "curation_entries_list_id_curation_lists_id_fk" FOREIGN KEY ("list_id") REFERENCES "public"."curation_lists"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "curation_entries" ADD CONSTRAINT "curation_entries_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "curation_entries" ADD CONSTRAINT "curation_entries_curator_id_users_id_fk" FOREIGN KEY ("curator_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "curation_lists" ADD CONSTRAINT "curation_lists_curator_id_users_id_fk" FOREIGN KEY ("curator_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_reporter_id_users_id_fk" FOREIGN KEY ("reporter_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_provenance_report_id_provenance_reports_id_fk" FOREIGN KEY ("provenance_report_id") REFERENCES "public"."provenance_reports"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "disputes" ADD CONSTRAINT "disputes_resolved_by_id_users_id_fk" FOREIGN KEY ("resolved_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "donations" ADD CONSTRAINT "donations_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "donations" ADD CONSTRAINT "donations_donor_id_users_id_fk" FOREIGN KEY ("donor_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "donations" ADD CONSTRAINT "donations_curator_ref_id_users_id_fk" FOREIGN KEY ("curator_ref_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feature_proposals" ADD CONSTRAINT "feature_proposals_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feature_proposals" ADD CONSTRAINT "feature_proposals_author_id_users_id_fk" FOREIGN KEY ("author_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feature_votes" ADD CONSTRAINT "feature_votes_proposal_id_feature_proposals_id_fk" FOREIGN KEY ("proposal_id") REFERENCES "public"."feature_proposals"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "feature_votes" ADD CONSTRAINT "feature_votes_voter_id_users_id_fk" FOREIGN KEY ("voter_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fork_edges" ADD CONSTRAINT "fork_edges_parent_project_id_projects_id_fk" FOREIGN KEY ("parent_project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "fork_edges" ADD CONSTRAINT "fork_edges_child_project_id_projects_id_fk" FOREIGN KEY ("child_project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "malware_reports" ADD CONSTRAINT "malware_reports_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "malware_reports" ADD CONSTRAINT "malware_reports_asset_id_release_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."release_assets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "malware_reports" ADD CONSTRAINT "malware_reports_reporter_id_users_id_fk" FOREIGN KEY ("reporter_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notification_channel_configs" ADD CONSTRAINT "notification_channel_configs_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "notifications" ADD CONSTRAINT "notifications_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patron_access_requests" ADD CONSTRAINT "patron_access_requests_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patron_access_requests" ADD CONSTRAINT "patron_access_requests_patron_id_users_id_fk" FOREIGN KEY ("patron_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "patron_access_requests" ADD CONSTRAINT "patron_access_requests_reviewed_by_id_users_id_fk" FOREIGN KEY ("reviewed_by_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playtime_sessions" ADD CONSTRAINT "playtime_sessions_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "playtime_sessions" ADD CONSTRAINT "playtime_sessions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_fingerprints" ADD CONSTRAINT "project_fingerprints_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_tiers" ADD CONSTRAINT "project_tiers_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_vouches" ADD CONSTRAINT "project_vouches_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "project_vouches" ADD CONSTRAINT "project_vouches_voucher_id_users_id_fk" FOREIGN KEY ("voucher_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "projects" ADD CONSTRAINT "projects_creator_id_users_id_fk" FOREIGN KEY ("creator_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provenance_reports" ADD CONSTRAINT "provenance_reports_candidate_project_id_projects_id_fk" FOREIGN KEY ("candidate_project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "provenance_reports" ADD CONSTRAINT "provenance_reports_matched_project_id_projects_id_fk" FOREIGN KEY ("matched_project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "release_assets" ADD CONSTRAINT "release_assets_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "slug_reservations" ADD CONSTRAINT "slug_reservations_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "split_configs" ADD CONSTRAINT "split_configs_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "split_ledger_entries" ADD CONSTRAINT "split_ledger_entries_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "split_ledger_entries" ADD CONSTRAINT "split_ledger_entries_recipient_user_id_users_id_fk" FOREIGN KEY ("recipient_user_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "split_recipients" ADD CONSTRAINT "split_recipients_split_config_id_split_configs_id_fk" FOREIGN KEY ("split_config_id") REFERENCES "public"."split_configs"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "split_recipients" ADD CONSTRAINT "split_recipients_recipient_project_id_projects_id_fk" FOREIGN KEY ("recipient_project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_tier_id_project_tiers_id_fk" FOREIGN KEY ("tier_id") REFERENCES "public"."project_tiers"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_subscriber_id_users_id_fk" FOREIGN KEY ("subscriber_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "subscriptions" ADD CONSTRAINT "subscriptions_curator_ref_id_users_id_fk" FOREIGN KEY ("curator_ref_id") REFERENCES "public"."users"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "bounties_github_issue_unique_idx" ON "bounties" USING btree ("github_issue_owner","github_issue_repo","github_issue_number");--> statement-breakpoint
CREATE INDEX "bounties_project_status_idx" ON "bounties" USING btree ("project_id","status");--> statement-breakpoint
CREATE INDEX "bounty_contributions_bounty_idx" ON "bounty_contributions" USING btree ("bounty_id");--> statement-breakpoint
CREATE UNIQUE INDEX "bounty_submissions_bounty_pr_unique_idx" ON "bounty_submissions" USING btree ("bounty_id","pr_number");--> statement-breakpoint
CREATE INDEX "curation_entries_project_status_idx" ON "curation_entries" USING btree ("project_id","status");--> statement-breakpoint
CREATE UNIQUE INDEX "curation_entries_list_project_unique_idx" ON "curation_entries" USING btree ("list_id","project_id");--> statement-breakpoint
CREATE INDEX "disputes_project_status_idx" ON "disputes" USING btree ("project_id","status");--> statement-breakpoint
CREATE INDEX "feature_proposals_project_idx" ON "feature_proposals" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "feature_votes_proposal_voter_unique_idx" ON "feature_votes" USING btree ("proposal_id","voter_id");--> statement-breakpoint
CREATE INDEX "feature_votes_voter_idx" ON "feature_votes" USING btree ("voter_id");--> statement-breakpoint
CREATE INDEX "fork_edges_parent_idx" ON "fork_edges" USING btree ("parent_project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "indexed_events_chain_tx_log_unique_idx" ON "indexed_events" USING btree ("chain_id","tx_hash","log_index");--> statement-breakpoint
CREATE INDEX "indexed_events_chain_block_idx" ON "indexed_events" USING btree ("chain_id","block_number");--> statement-breakpoint
CREATE INDEX "indexed_events_payload_gin_idx" ON "indexed_events" USING gin ("payload_json");--> statement-breakpoint
CREATE UNIQUE INDEX "malware_reports_open_unique_idx" ON "malware_reports" USING btree ("project_id","reporter_id") WHERE "malware_reports"."status" = 'OPEN';--> statement-breakpoint
CREATE UNIQUE INDEX "notification_channel_configs_user_channel_unique_idx" ON "notification_channel_configs" USING btree ("user_id","channel");--> statement-breakpoint
CREATE INDEX "notifications_user_channel_created_idx" ON "notifications" USING btree ("user_id","channel","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "patron_access_requests_project_patron_unique_idx" ON "patron_access_requests" USING btree ("project_id","patron_id");--> statement-breakpoint
CREATE INDEX "playtime_sessions_ip_heartbeat_idx" ON "playtime_sessions" USING btree ("ip_hash","last_heartbeat_at");--> statement-breakpoint
CREATE INDEX "playtime_sessions_project_user_idx" ON "playtime_sessions" USING btree ("project_id","user_id");--> statement-breakpoint
CREATE INDEX "processed_webhook_deliveries_created_idx" ON "processed_webhook_deliveries" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "project_fingerprints_band0_idx" ON "project_fingerprints" USING btree ("band0");--> statement-breakpoint
CREATE INDEX "project_fingerprints_band1_idx" ON "project_fingerprints" USING btree ("band1");--> statement-breakpoint
CREATE INDEX "project_fingerprints_band2_idx" ON "project_fingerprints" USING btree ("band2");--> statement-breakpoint
CREATE INDEX "project_fingerprints_band3_idx" ON "project_fingerprints" USING btree ("band3");--> statement-breakpoint
CREATE INDEX "project_tiers_project_idx" ON "project_tiers" USING btree ("project_id");--> statement-breakpoint
CREATE UNIQUE INDEX "project_vouches_project_voucher_unique_idx" ON "project_vouches" USING btree ("project_id","voucher_id");--> statement-breakpoint
CREATE INDEX "projects_github_repo_idx" ON "projects" USING btree ("github_owner","github_repo");--> statement-breakpoint
CREATE INDEX "projects_discovery_rank_idx" ON "projects" USING btree ("discovery_status","discovery_score");--> statement-breakpoint
CREATE INDEX "provenance_reports_candidate_idx" ON "provenance_reports" USING btree ("candidate_project_id");--> statement-breakpoint
CREATE INDEX "release_assets_project_idx" ON "release_assets" USING btree ("project_id");--> statement-breakpoint
CREATE INDEX "release_assets_unlock_status_idx" ON "release_assets" USING btree ("unlock_status");--> statement-breakpoint
CREATE INDEX "siwe_nonces_expires_idx" ON "siwe_nonces" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "slug_reservations_expires_idx" ON "slug_reservations" USING btree ("expires_at");--> statement-breakpoint
CREATE INDEX "split_ledger_recipient_addr_idx" ON "split_ledger_entries" USING btree ("recipient_address");--> statement-breakpoint
CREATE INDEX "split_ledger_recipient_user_idx" ON "split_ledger_entries" USING btree ("recipient_user_id");--> statement-breakpoint
CREATE INDEX "split_recipients_config_idx" ON "split_recipients" USING btree ("split_config_id");--> statement-breakpoint
CREATE INDEX "subscriptions_project_user_status_idx" ON "subscriptions" USING btree ("project_id","subscriber_id","status");--> statement-breakpoint
CREATE INDEX "subscriptions_status_expires_idx" ON "subscriptions" USING btree ("status","expires_at");--> statement-breakpoint
CREATE INDEX "subscriptions_subscriber_idx" ON "subscriptions" USING btree ("subscriber_id");--> statement-breakpoint
CREATE UNIQUE INDEX "subscriptions_active_unique_idx" ON "subscriptions" USING btree ("project_id","subscriber_id") WHERE "subscriptions"."status" = 'ACTIVE';
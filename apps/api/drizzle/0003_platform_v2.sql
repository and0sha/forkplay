DO $$ BEGIN
  CREATE TYPE "public"."checkout_session_kind" AS ENUM('SUBSCRIPTION', 'DONATION');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "public"."checkout_provider" AS ENUM('FIAT_ADAPTER', 'TELEGRAM_TRIBUTE');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "public"."checkout_session_status" AS ENUM('PENDING', 'CONFIRMED', 'FAILED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "public"."sandbox_runtime_type" AS ENUM('HTML5', 'WEBGL', 'CANVAS', 'PYTHON_PYODIDE');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "public"."media_kind" AS ENUM('COVER', 'SCREENSHOT', 'GIF', 'VIDEO');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "public"."devlog_visibility" AS ENUM('PUBLIC', 'PATRON_ONLY');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "public"."leaderboard_sort_direction" AS ENUM('DESC', 'ASC');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "public"."upload_scan_status" AS ENUM('PENDING', 'CLEAN', 'INFECTED', 'FAILED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "public"."storage_backend" AS ENUM('LOCAL', 'S3_R2');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "checkout_sessions" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"external_payment_id" varchar(128) NOT NULL,
	"kind" "checkout_session_kind" NOT NULL,
	"provider" "checkout_provider" DEFAULT 'FIAT_ADAPTER' NOT NULL,
	"project_id" uuid NOT NULL,
	"tier_id" uuid,
	"buyer_id" varchar(128) NOT NULL,
	"curator_ref_id" uuid,
	"amount_usdc" numeric(20, 6) NOT NULL,
	"fiat_currency" varchar(10) DEFAULT 'USD' NOT NULL,
	"fiat_amount_minor" integer NOT NULL,
	"checkout_url" text NOT NULL,
	"status" "checkout_session_status" DEFAULT 'PENDING' NOT NULL,
	"refunded" boolean DEFAULT false NOT NULL,
	"consumed_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "checkout_sessions_external_payment_id_unique" UNIQUE("external_payment_id")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "checkout_sessions_project_status_idx" ON "checkout_sessions" USING btree ("project_id","status");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "checkout_sessions_created_idx" ON "checkout_sessions" USING btree ("created_at");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "project_sandbox_builds" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"runtime_type" "sandbox_runtime_type" DEFAULT 'HTML5' NOT NULL,
	"entry_file" varchar(200) DEFAULT 'index.html' NOT NULL,
	"bundle_storage_key" text,
	"inline_html" text,
	"files_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"allow_pointer_lock" boolean DEFAULT true NOT NULL,
	"allow_audio" boolean DEFAULT true NOT NULL,
	"sdk_version" varchar(32) DEFAULT '1.0' NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_sandbox_builds_project_id_unique" UNIQUE("project_id")
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "project_media" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"kind" "media_kind" NOT NULL,
	"url" text NOT NULL,
	"thumbnail_url" text,
	"storage_key" text,
	"mime_type" varchar(100) NOT NULL,
	"width" integer,
	"height" integer,
	"duration_seconds" integer,
	"caption" varchar(240),
	"sort_order" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_media_project_sort_idx" ON "project_media" USING btree ("project_id","sort_order");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "project_devlogs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"author_id" uuid NOT NULL REFERENCES "public"."users"("id"),
	"title" varchar(160) NOT NULL,
	"body_markdown" text NOT NULL,
	"visibility" "devlog_visibility" DEFAULT 'PUBLIC' NOT NULL,
	"release_tag" varchar(64),
	"cover_media_url" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "project_devlogs_project_created_idx" ON "project_devlogs" USING btree ("project_id","created_at" DESC);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "project_reviews" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"author_id" uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE cascade,
	"rating" integer NOT NULL,
	"title" varchar(120) NOT NULL,
	"body" text NOT NULL,
	"verified_playtime_seconds_at_post" integer NOT NULL,
	"helpful_count" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_reviews_rating_range" CHECK ("rating" >= 1 AND "rating" <= 5)
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "project_reviews_project_author_unique_idx" ON "project_reviews" USING btree ("project_id","author_id");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "project_leaderboards" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"board_key" varchar(64) NOT NULL,
	"title" varchar(120) NOT NULL,
	"unit" varchar(32) DEFAULT 'pts' NOT NULL,
	"sort_direction" "leaderboard_sort_direction" DEFAULT 'DESC' NOT NULL,
	"inherited_from_board_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "project_leaderboards_project_key_unique_idx" ON "project_leaderboards" USING btree ("project_id","board_key");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "leaderboard_entries" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"leaderboard_id" uuid NOT NULL REFERENCES "public"."project_leaderboards"("id") ON DELETE cascade,
	"user_id" uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE cascade,
	"project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"score" double precision NOT NULL,
	"metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"achieved_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "leaderboard_entries_board_user_project_unique_idx" ON "leaderboard_entries" USING btree ("leaderboard_id","user_id","project_id");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "leaderboard_entries_board_score_idx" ON "leaderboard_entries" USING btree ("leaderboard_id","score");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "project_achievements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"code" varchar(64) NOT NULL,
	"title" varchar(120) NOT NULL,
	"description" varchar(400) NOT NULL,
	"icon_badge" varchar(32) DEFAULT 'TROPHY' NOT NULL,
	"points" integer DEFAULT 10 NOT NULL,
	"inherited_from_achievement_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "project_achievements_project_code_unique_idx" ON "project_achievements" USING btree ("project_id","code");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "user_achievements" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"achievement_id" uuid NOT NULL REFERENCES "public"."project_achievements"("id") ON DELETE cascade,
	"user_id" uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE cascade,
	"unlocked_in_project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"unlocked_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "user_achievements_achievement_user_unique_idx" ON "user_achievements" USING btree ("achievement_id","user_id");--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "fork_diffs" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"child_project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"parent_project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"summary_text" text NOT NULL,
	"provider" varchar(64) DEFAULT 'deterministic-ast' NOT NULL,
	"changed_files_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"commits_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"hook_changes_json" jsonb NOT NULL,
	"before_screenshot_url" text,
	"after_screenshot_url" text,
	"computed_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "fork_diffs_child_project_id_unique" UNIQUE("child_project_id")
);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "uploaded_assets" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"uploader_id" uuid NOT NULL REFERENCES "public"."users"("id"),
	"project_id" uuid REFERENCES "public"."projects"("id") ON DELETE set null,
	"storage_backend" "storage_backend" NOT NULL,
	"storage_key" varchar(512) NOT NULL,
	"public_url" text NOT NULL,
	"original_filename" varchar(255) NOT NULL,
	"mime_type" varchar(120) NOT NULL,
	"size_bytes" bigint NOT NULL,
	"sha256" varchar(64) NOT NULL,
	"scan_status" "upload_scan_status" DEFAULT 'PENDING' NOT NULL,
	"scan_engine" varchar(64) DEFAULT 'heuristic' NOT NULL,
	"scan_detail_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "uploaded_assets_storage_key_unique" UNIQUE("storage_key")
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "uploaded_assets_uploader_created_idx" ON "uploaded_assets" USING btree ("uploader_id","created_at" DESC);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "project_visual_embeddings" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"media_id" uuid REFERENCES "public"."project_media"("id") ON DELETE set null,
	"embedding_model" varchar(120) DEFAULT 'forkplay-visual-grid-v1' NOT NULL,
	"embedding_dim" integer DEFAULT 64 NOT NULL,
	"embedding_vector" double precision[] NOT NULL,
	"palette_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"style_tags_json" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"content_hash" varchar(64) NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "project_visual_embeddings_project_id_unique" UNIQUE("project_id")
);--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    CREATE EXTENSION IF NOT EXISTS vector;
    ALTER TABLE "project_visual_embeddings"
      ADD COLUMN IF NOT EXISTS "embedding_pgvec" vector(64);
    CREATE INDEX IF NOT EXISTS "project_visual_embeddings_hnsw_idx"
      ON "project_visual_embeddings"
      USING hnsw ("embedding_pgvec" vector_cosine_ops);
    ALTER TABLE "project_embeddings"
      ADD COLUMN IF NOT EXISTS "embedding_pgvec" vector(256);
    CREATE INDEX IF NOT EXISTS "project_embeddings_hnsw_idx"
      ON "project_embeddings"
      USING hnsw ("embedding_pgvec" vector_cosine_ops);
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pgvector unavailable, using portable double precision[] fallback: %', SQLERRM;
END $$;

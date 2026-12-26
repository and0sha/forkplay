DO $$ BEGIN
  CREATE TYPE "public"."multiplayer_room_mode" AS ENUM('WEBRTC_MESH', 'WS_RELAY', 'HYBRID');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
DO $$ BEGIN
  CREATE TYPE "public"."multiplayer_room_status" AS ENUM('OPEN', 'IN_GAME', 'CLOSED');
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "cloud_saves" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE cascade,
	"project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"slot_key" varchar(64) NOT NULL,
	"revision" integer DEFAULT 1 NOT NULL,
	"schema_version" integer DEFAULT 1 NOT NULL,
	"lineage_root_project_id" uuid REFERENCES "public"."projects"("id") ON DELETE set null,
	"migrated_from_project_id" uuid REFERENCES "public"."projects"("id") ON DELETE set null,
	"migrated_from_save_id" uuid,
	"state_json" jsonb NOT NULL,
	"state_sha256" varchar(64) NOT NULL,
	"size_bytes" integer NOT NULL,
	"playtime_seconds" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "cloud_saves_user_project_slot_unique_idx" ON "cloud_saves" USING btree ("user_id","project_id","slot_key");--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "cloud_saves_user_updated_idx" ON "cloud_saves" USING btree ("user_id","updated_at" DESC);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "ghost_replays" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"user_id" uuid NOT NULL REFERENCES "public"."users"("id") ON DELETE cascade,
	"board_key" varchar(64) DEFAULT 'default' NOT NULL,
	"title" varchar(120) NOT NULL,
	"duration_ms" integer NOT NULL,
	"score" double precision NOT NULL,
	"tick_rate_hz" integer DEFAULT 30 NOT NULL,
	"frames_json" jsonb NOT NULL,
	"frames_sha256" varchar(64) NOT NULL,
	"metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "ghost_replays_project_board_score_idx" ON "ghost_replays" USING btree ("project_id","board_key","score" DESC);--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "multiplayer_rooms" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"room_code" varchar(12) NOT NULL,
	"project_id" uuid NOT NULL REFERENCES "public"."projects"("id") ON DELETE cascade,
	"host_user_id" uuid REFERENCES "public"."users"("id") ON DELETE set null,
	"host_peer_id" varchar(64) NOT NULL,
	"name" varchar(80) NOT NULL,
	"mode" "multiplayer_room_mode" DEFAULT 'HYBRID' NOT NULL,
	"max_players" integer DEFAULT 4 NOT NULL,
	"is_public" boolean DEFAULT true NOT NULL,
	"allow_forks" boolean DEFAULT true NOT NULL,
	"password_hash" varchar(128),
	"status" "multiplayer_room_status" DEFAULT 'OPEN' NOT NULL,
	"metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "multiplayer_rooms_room_code_unique" UNIQUE("room_code"),
	CONSTRAINT "multiplayer_rooms_max_players_range" CHECK ("max_players" >= 2 AND "max_players" <= 16)
);--> statement-breakpoint
CREATE INDEX IF NOT EXISTS "multiplayer_rooms_project_status_public_idx" ON "multiplayer_rooms" USING btree ("project_id","status","is_public");

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM (
      SELECT project_id, sort_order
      FROM project_tiers
      GROUP BY project_id, sort_order
      HAVING COUNT(*) > 1
    ) dup
  ) THEN
    WITH ranked AS (
      SELECT
        id,
        ROW_NUMBER() OVER (
          PARTITION BY project_id
          ORDER BY sort_order ASC, created_at ASC, id ASC
        ) - 1 AS next_sort_order
      FROM project_tiers
    )
    UPDATE project_tiers pt
    SET sort_order = ranked.next_sort_order
    FROM ranked
    WHERE pt.id = ranked.id
      AND pt.sort_order IS DISTINCT FROM ranked.next_sort_order;
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "project_tiers_project_sort_order_unique_idx"
  ON "project_tiers" USING btree ("project_id", "sort_order");
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM (
      SELECT project_id, reporter_id
      FROM disputes
      WHERE status = 'OPEN'
      GROUP BY project_id, reporter_id
      HAVING COUNT(*) > 1
    ) dup
  ) THEN
    WITH ranked AS (
      SELECT
        id,
        ROW_NUMBER() OVER (
          PARTITION BY project_id, reporter_id
          ORDER BY created_at DESC, id DESC
        ) AS rn
      FROM disputes
      WHERE status = 'OPEN'
    )
    UPDATE disputes d
    SET
      status = 'DISMISSED',
      resolution = COALESCE(d.resolution, 'Deduplicated duplicate OPEN dispute during migration 0010'),
      resolved_at = COALESCE(d.resolved_at, NOW())
    FROM ranked
    WHERE d.id = ranked.id
      AND ranked.rn > 1;
  END IF;
END $$;
--> statement-breakpoint
CREATE UNIQUE INDEX IF NOT EXISTS "disputes_open_project_reporter_unique_idx"
  ON "disputes" USING btree ("project_id", "reporter_id")
  WHERE "status" = 'OPEN';
--> statement-breakpoint
ALTER TABLE "pending_split_attachments"
  ADD COLUMN IF NOT EXISTS "attempts" integer DEFAULT 0 NOT NULL;
--> statement-breakpoint
ALTER TABLE "checkout_sessions"
  ADD COLUMN IF NOT EXISTS "metadata_json" jsonb DEFAULT '{}'::jsonb NOT NULL;
--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    CREATE EXTENSION IF NOT EXISTS vector;
    ALTER TABLE "project_embeddings"
      ADD COLUMN IF NOT EXISTS "neural_pgvec_1536" vector(1536);
    CREATE INDEX IF NOT EXISTS "project_embeddings_neural_1536_hnsw_idx"
      ON "project_embeddings" USING hnsw ("neural_pgvec_1536" vector_cosine_ops);
  END IF;
EXCEPTION
  WHEN OTHERS THEN
    NULL;
END $$;

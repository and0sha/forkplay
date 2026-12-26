ALTER TABLE "project_embeddings"
  ADD COLUMN IF NOT EXISTS "provider" varchar(64) DEFAULT 'hybrid-local' NOT NULL,
  ADD COLUMN IF NOT EXISTS "clip_model" varchar(120),
  ADD COLUMN IF NOT EXISTS "clip_dim" integer,
  ADD COLUMN IF NOT EXISTS "clip_text_vector" double precision[];--> statement-breakpoint
ALTER TABLE "project_visual_embeddings"
  ADD COLUMN IF NOT EXISTS "provider" varchar(64) DEFAULT 'local-grid' NOT NULL,
  ADD COLUMN IF NOT EXISTS "modality" varchar(32) DEFAULT 'IMAGE' NOT NULL,
  ADD COLUMN IF NOT EXISTS "clip_text_alignment_score" double precision DEFAULT 0;--> statement-breakpoint
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'vector') THEN
    CREATE EXTENSION IF NOT EXISTS vector;

    ALTER TABLE "project_embeddings"
      ADD COLUMN IF NOT EXISTS "neural_pgvec_384" vector(384),
      ADD COLUMN IF NOT EXISTS "neural_pgvec_768" vector(768),
      ADD COLUMN IF NOT EXISTS "neural_pgvec_1024" vector(1024),
      ADD COLUMN IF NOT EXISTS "clip_pgvec_512" vector(512),
      ADD COLUMN IF NOT EXISTS "clip_pgvec_768" vector(768);

    CREATE INDEX IF NOT EXISTS "project_embeddings_neural_384_hnsw_idx"
      ON "project_embeddings"
      USING hnsw ("neural_pgvec_384" vector_cosine_ops)
      WITH (m = 16, ef_construction = 64)
      WHERE "neural_pgvec_384" IS NOT NULL;

    CREATE INDEX IF NOT EXISTS "project_embeddings_neural_768_hnsw_idx"
      ON "project_embeddings"
      USING hnsw ("neural_pgvec_768" vector_cosine_ops)
      WITH (m = 16, ef_construction = 64)
      WHERE "neural_pgvec_768" IS NOT NULL;

    CREATE INDEX IF NOT EXISTS "project_embeddings_neural_1024_hnsw_idx"
      ON "project_embeddings"
      USING hnsw ("neural_pgvec_1024" vector_cosine_ops)
      WITH (m = 16, ef_construction = 64)
      WHERE "neural_pgvec_1024" IS NOT NULL;

    CREATE INDEX IF NOT EXISTS "project_embeddings_clip_512_hnsw_idx"
      ON "project_embeddings"
      USING hnsw ("clip_pgvec_512" vector_cosine_ops)
      WITH (m = 16, ef_construction = 64)
      WHERE "clip_pgvec_512" IS NOT NULL;

    CREATE INDEX IF NOT EXISTS "project_embeddings_clip_768_hnsw_idx"
      ON "project_embeddings"
      USING hnsw ("clip_pgvec_768" vector_cosine_ops)
      WITH (m = 16, ef_construction = 64)
      WHERE "clip_pgvec_768" IS NOT NULL;

    ALTER TABLE "project_visual_embeddings"
      ADD COLUMN IF NOT EXISTS "clip_pgvec_512" vector(512),
      ADD COLUMN IF NOT EXISTS "clip_pgvec_768" vector(768);

    CREATE INDEX IF NOT EXISTS "project_visual_embeddings_clip_512_hnsw_idx"
      ON "project_visual_embeddings"
      USING hnsw ("clip_pgvec_512" vector_cosine_ops)
      WITH (m = 16, ef_construction = 64)
      WHERE "clip_pgvec_512" IS NOT NULL;

    CREATE INDEX IF NOT EXISTS "project_visual_embeddings_clip_768_hnsw_idx"
      ON "project_visual_embeddings"
      USING hnsw ("clip_pgvec_768" vector_cosine_ops)
      WITH (m = 16, ef_construction = 64)
      WHERE "clip_pgvec_768" IS NOT NULL;
  END IF;
EXCEPTION WHEN OTHERS THEN
  RAISE NOTICE 'pgvector unavailable, using portable double precision[] fallback: %', SQLERRM;
END $$;

ALTER TABLE "projects"
  ADD COLUMN IF NOT EXISTS "github_repo_verified" boolean DEFAULT false NOT NULL;

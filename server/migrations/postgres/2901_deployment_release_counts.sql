-- T29: how many landed commits a production deployment released and how many AI lines they carried (09 section 10 E3).
-- `production_mark` fills them; facts_sync (T30) copies them into `fact_deployment`.
ALTER TABLE deployments ADD COLUMN IF NOT EXISTS commits_released int NULL,
                        ADD COLUMN IF NOT EXISTS ai_lines_released int NULL;
-- Which deployment marked a commit: `production_mark` counts exactly its own commits (two deployments may share a time).
ALTER TABLE repo_commits ADD COLUMN IF NOT EXISTS in_production_deployment_id uuid NULL;

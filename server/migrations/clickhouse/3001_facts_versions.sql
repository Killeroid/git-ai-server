-- T30 (09 section 10 A8, E3, G12): columns and copies that `facts_sync` needs beyond the seeded 0401 schema. Additive and idempotent.
-- `synced_at` is when the row was copied (lag measurement); the engines keep `updated_at` as their version column (G12).
ALTER TABLE {{CH_DB}}.fact_pr ADD COLUMN IF NOT EXISTS landed_lines Nullable(UInt32);
ALTER TABLE {{CH_DB}}.fact_pr ADD COLUMN IF NOT EXISTS landed_ai_lines Nullable(UInt32);
ALTER TABLE {{CH_DB}}.fact_pr ADD COLUMN IF NOT EXISTS synced_at DateTime64(3, 'UTC') DEFAULT now64(3);
ALTER TABLE {{CH_DB}}.fact_pr_review ADD COLUMN IF NOT EXISTS synced_at DateTime64(3, 'UTC') DEFAULT now64(3);
ALTER TABLE {{CH_DB}}.fact_pr_review_comment ADD COLUMN IF NOT EXISTS synced_at DateTime64(3, 'UTC') DEFAULT now64(3);
ALTER TABLE {{CH_DB}}.fact_check_run ADD COLUMN IF NOT EXISTS synced_at DateTime64(3, 'UTC') DEFAULT now64(3);
ALTER TABLE {{CH_DB}}.fact_push ADD COLUMN IF NOT EXISTS synced_at DateTime64(3, 'UTC') DEFAULT now64(3);
ALTER TABLE {{CH_DB}}.fact_deployment ADD COLUMN IF NOT EXISTS synced_at DateTime64(3, 'UTC') DEFAULT now64(3);
-- Copies for Cube's team and external-contributor dimensions (D63). Keys only: a member's role is read from Postgres by the api.
CREATE TABLE IF NOT EXISTS {{CH_DB}}.org_memberships (org_id UUID, person_id UUID, updated_at DateTime64(3, 'UTC'), is_deleted UInt8) ENGINE = ReplacingMergeTree(updated_at, is_deleted) ORDER BY (org_id, person_id);
CREATE TABLE IF NOT EXISTS {{CH_DB}}.team_managers (org_id UUID, team_id UUID, person_id UUID, updated_at DateTime64(3, 'UTC'), is_deleted UInt8) ENGINE = ReplacingMergeTree(updated_at, is_deleted) ORDER BY (org_id, team_id, person_id);

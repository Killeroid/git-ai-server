-- T34: PR-level AI shares written by `pr_final` and copied to ClickHouse `fact_pr` by `facts_sync` (09 section 10 E3,
-- SPECS FUN-009). Additive only (09 section 3.3, 10 A8).
ALTER TABLE pull_requests ADD COLUMN IF NOT EXISTS ai_share_landed real NULL,
                          ADD COLUMN IF NOT EXISTS ai_share_peak real NULL,
                          ADD COLUMN IF NOT EXISTS landed_lines int NULL,
                          ADD COLUMN IF NOT EXISTS landed_ai_lines int NULL;

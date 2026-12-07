-- T26: where the GitHub backfill of one repo and one `since` stopped, so a retried or restarted job continues there
-- (09 section 3.3, 10 A8; additive only). One row per (org, repo, since): the daily 2 day catch-up has its own `since`.
CREATE TABLE IF NOT EXISTS backfill_progress (
  org_id uuid NOT NULL, repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  since timestamptz NOT NULL,
  stage text NOT NULL CHECK (stage IN ('pulls','deployments','done')),
  next_url text NULL,              -- next page URL of the current stage
  prs_done int NOT NULL DEFAULT 0,   -- PRs written (a PR is counted once: a resume skips the finished part of its page)
  page_pos int NOT NULL DEFAULT 0,   -- items of the current page already handled (written or skipped)
  prs_skipped int NOT NULL DEFAULT 0, -- PRs and deployments skipped for good (404, 410, 422, 403, unstorable); see the hand-off
  last_skipped bigint NULL,          -- number of the last skipped PR (or id of the last skipped deployment)
  fail_item bigint NULL, fail_count int NOT NULL DEFAULT 0,  -- consecutive transient failures of one item, kept across runs
  empty_pauses int NOT NULL DEFAULT 0, -- planned pauses in a row that handled nothing; the job fails after 50
  started_at timestamptz NOT NULL, finished_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, repo_id, since));
CREATE INDEX IF NOT EXISTS backfill_progress_repo ON backfill_progress (repo_id);
DROP TRIGGER IF EXISTS backfill_progress_set_updated_at ON backfill_progress;
CREATE TRIGGER backfill_progress_set_updated_at BEFORE UPDATE ON backfill_progress
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
-- row-level security, as on every org-owned table (09 section 10 G34 item 11, G39 item 5, G53)
ALTER TABLE backfill_progress ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON backfill_progress;
CREATE POLICY org_isolation ON backfill_progress
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all')
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all');

-- T31: covering index for the coverage API (GET /v1/coverage): the landed-commit scan by window reads tracking, repo and
-- author from the index alone. Add-only.
CREATE INDEX IF NOT EXISTS repo_commits_landed_cov
  ON repo_commits (org_id, landed_at) INCLUDE (tracking, repo_id, author_person_id) WHERE landed;

-- T24: landed scan and attribution (09 section 10 A8: idempotent, indexes only).
-- The sweep finds pending commits past the grace period and untracked commits to re-check by org and class.
CREATE INDEX IF NOT EXISTS repo_commits_tracking ON repo_commits (org_id, tracking, pending_since);
-- One agent identity per org, kind and pattern regardless of case (patterns match case-insensitively).
CREATE UNIQUE INDEX IF NOT EXISTS agent_identities_unique_lower
  ON agent_identities (org_id, match_kind, lower(pattern)) NULLS NOT DISTINCT;
-- note_for_commit (T14, migration 1401) finds another org's note by commit_sha alone; T24 asks it per landed commit and
-- in the sweep (review note T24-R3). The primary key (org_id, commit_sha) cannot serve that lookup.
CREATE INDEX IF NOT EXISTS notes_commit_sha ON notes (commit_sha);

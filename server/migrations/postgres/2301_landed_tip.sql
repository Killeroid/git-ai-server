-- T23: the last default-branch head that T24's landed_scan processed (T24 writes it, T23 reads it in repo_sync).
-- NULL = no landed scan has finished for the repo yet.
ALTER TABLE repos ADD COLUMN IF NOT EXISTS landed_tip_sha text NULL;
-- T23: set by repo_sync in the transaction that enqueues the first landed_scan and github_backfill. NULL = the repo
-- has not had its first sync yet, whoever fetched its mirror before (ensureFresh by another job sets last_fetched_at).
ALTER TABLE repos ADD COLUMN IF NOT EXISTS initial_sync_at timestamptz NULL;

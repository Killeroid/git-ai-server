-- T25: fields the GitHub normalization needs beyond the seeded 0401 schema (09 section 3.3, 10 A8; additive only).
-- gh_updated_at: GitHub's `updated_at` of the last applied pull_request payload, so out-of-order events never move a PR back.
ALTER TABLE pull_requests ADD COLUMN IF NOT EXISTS gh_updated_at timestamptz NULL;
-- original_commit_id: the commit a review comment was first made on, so T28 can blame an outdated comment (`line` NULL) there.
ALTER TABLE pr_review_comments ADD COLUMN IF NOT EXISTS original_commit_id text NULL;
-- gh_updated_at on threads: the event time of the last applied resolve or unresolve, so an older event never undoes a newer one.
ALTER TABLE pr_review_threads ADD COLUMN IF NOT EXISTS gh_updated_at timestamptz NULL;

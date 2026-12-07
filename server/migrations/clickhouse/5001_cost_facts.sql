-- T50 (09 section 10 G40 items 1 and 2): API-equivalent cost per git-ai session and its allocation to commits. Written by the
-- worker job `cost_allocation`; every row of a rerun carries a newer `computed_at`, so ReplacingMergeTree keeps the latest
-- (read both tables with FINAL). Additive and idempotent.
-- One row per git-ai session and model: Claude Code from `fact_cc_cost` (joined through the session key), other agents from
-- `fact_token_usage`, never both for one agent (SPECS OTL-015).
CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_session_cost (
  org_id UUID, session_key String, external_session_id String, person_id Nullable(UUID),
  tool LowCardinality(String), model LowCardinality(String), cost_usd Float64,
  input_tokens UInt64, output_tokens UInt64, cache_read_tokens UInt64, cache_creation_tokens UInt64,
  first_ts DateTime64(3, 'UTC'), last_ts DateTime64(3, 'UTC'), computed_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(computed_at)
ORDER BY (org_id, session_key, model);

-- A session's cost and tokens split over the commits whose current note lists it, by the session's AI lines per commit.
CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_commit_cost (
  org_id UUID, repo_id UUID, commit_sha String, pr_id Nullable(UUID), session_key String, model LowCardinality(String),
  share Float64, cost_usd Float64, tokens UInt64, landed UInt8, computed_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(computed_at)
ORDER BY (org_id, repo_id, commit_sha, session_key, model);

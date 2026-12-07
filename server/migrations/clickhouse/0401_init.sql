-- T04: every ClickHouse table, dictionary and role except the OTel exporter tables (0402) and the T50 cost facts.
-- Double-brace placeholders (CH_DB and friends) are replaced by gitai_core::migrate. Every statement is IF NOT EXISTS so a half-applied file can be re-run.

CREATE DATABASE IF NOT EXISTS {{CH_DB}};
CREATE DATABASE IF NOT EXISTS {{CH_QUARANTINE_DB}};

-- event_hash = lowercase hex sha256 of  "{e}|{t}|{canonical_json(v)}|{canonical_json(a)}"
-- where canonical_json sorts object keys and has no whitespace. T16 computes it; it makes re-sent events dedupe.
CREATE TABLE IF NOT EXISTS {{CH_DB}}.gitai_events_raw (
  org_id UUID, received_at DateTime64(3, 'UTC'), event_ts DateTime64(3, 'UTC'), event_id UInt16,
  event_hash FixedString(64), batch_id UUID, event_index UInt32,
  install_id String, person_id Nullable(UUID), repo_url String,
  attrs String, values String
) ENGINE = ReplacingMergeTree(received_at)
PARTITION BY toYYYYMM(event_ts) ORDER BY (org_id, event_id, event_ts, event_hash)
TTL toDateTime(received_at) + INTERVAL 400 DAY;

-- One row per tool/model entry of a Committed event; the aggregate entry has tool='all', model=''.
-- tool_model_pairs entries "claude::claude-opus-4" split on the first "::".
CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_committed (
  org_id UUID, event_ts DateTime64(3, 'UTC'), received_at DateTime64(3, 'UTC'), event_hash FixedString(64),
  person_id Nullable(UUID), author String, repo_url String, repo_id Nullable(UUID),
  commit_sha String, base_commit_sha String, branch String,
  tool LowCardinality(String), model LowCardinality(String),
  human_additions UInt32, git_diff_added_lines UInt32, git_diff_deleted_lines UInt32,
  ai_additions UInt32, ai_accepted UInt32,
  first_checkpoint_ts Nullable(DateTime64(3, 'UTC')), commit_subject Nullable(String),
  author_ts Nullable(DateTime64(3, 'UTC')), commit_ts Nullable(DateTime64(3, 'UTC')),
  patch_id Nullable(String), commit_source Nullable(String), git_ai_version LowCardinality(String)
) ENGINE = ReplacingMergeTree(received_at)
PARTITION BY toYYYYMM(event_ts) ORDER BY (org_id, commit_sha, tool, model);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_rewrite_committed (
  org_id UUID, event_ts DateTime64(3, 'UTC'), received_at DateTime64(3, 'UTC'), event_hash FixedString(64),
  person_id Nullable(UUID), repo_url String, repo_id Nullable(UUID),
  commit_sha String, base_commit_sha String, branch String,
  tool LowCardinality(String), model LowCardinality(String),
  human_additions UInt32, git_diff_added_lines UInt32, git_diff_deleted_lines UInt32,
  ai_additions UInt32, ai_accepted UInt32,
  operation_kind LowCardinality(String), original_commit_shas Array(String), git_ai_version LowCardinality(String)
) ENGINE = ReplacingMergeTree(received_at)
PARTITION BY toYYYYMM(event_ts) ORDER BY (org_id, commit_sha, tool, model);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_checkpoint (
  org_id UUID, event_ts DateTime64(3, 'UTC'), received_at DateTime64(3, 'UTC'), event_hash FixedString(64),
  checkpoint_ts DateTime64(3, 'UTC'), person_id Nullable(UUID), author String,
  repo_url String, branch String, base_commit_sha String,
  session_id String, external_session_id String, trace_id String,
  tool LowCardinality(String), model LowCardinality(String),
  file_path String, kind LowCardinality(String),
  lines_added UInt32, lines_deleted UInt32, lines_added_sloc UInt32, lines_deleted_sloc UInt32,
  external_tool_use_id Nullable(String), edit_kind Nullable(String), checkpoint_type Nullable(String),
  git_ai_version LowCardinality(String)
) ENGINE = ReplacingMergeTree(received_at)
PARTITION BY toYYYYMM(checkpoint_ts) ORDER BY (org_id, session_id, checkpoint_ts, file_path, trace_id, event_hash);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_agent_usage (
  org_id UUID, event_ts DateTime64(3, 'UTC'), received_at DateTime64(3, 'UTC'), event_hash FixedString(64),
  person_id Nullable(UUID), session_id String, external_session_id String,
  tool LowCardinality(String), model LowCardinality(String), repo_url String, branch String,
  git_ai_version LowCardinality(String)
) ENGINE = ReplacingMergeTree(received_at)
PARTITION BY toYYYYMM(event_ts) ORDER BY (org_id, event_ts, event_hash);

-- Transcript store (F3). event_key = external_event_id if present, else 'h_' || event_hash (TRN-002; T17).
-- excluded = 1 when the repo matched prompt_exclusion_patterns; raw_json is then ''.
CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_session_events (
  org_id UUID, event_ts DateTime64(3, 'UTC'), received_at DateTime64(3, 'UTC'), person_id Nullable(UUID),
  session_id String, external_session_id String, parent_session_id String, external_parent_session_id String,
  tool LowCardinality(String), repo_url String, event_key String,
  external_event_id String, external_parent_event_id String, external_tool_use_id String, trace_id String,
  excluded UInt8, raw_json String
) ENGINE = ReplacingMergeTree(received_at)
PARTITION BY toYYYYMM(event_ts) ORDER BY (org_id, session_id, event_key);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_token_usage (
  org_id UUID, session_id String, model LowCardinality(String), speed UInt8, bucket_ts DateTime64(3, 'UTC'),
  emitted_seq UInt64, received_at DateTime64(3, 'UTC'),
  person_id Nullable(UUID), tool LowCardinality(String), external_session_id String, parent_session_id String,
  repo_url String, repo_id Nullable(UUID), pricing_catalog String,
  input_tokens UInt64, output_tokens UInt64, cache_read_tokens UInt64, cache_write_tokens UInt64,
  total_tokens UInt64, reasoning_output_tokens UInt64, est_cost_micro_usd UInt64, message_count UInt32,
  speed_inferred UInt8, cache_write_1h_tokens UInt64,
  long_context_input_tokens UInt64, long_context_output_tokens UInt64, long_context_cache_read_tokens UInt64,
  long_context_cache_write_tokens UInt64, long_context_cache_write_1h_tokens UInt64,
  transcript_cost_micro_usd UInt64
) ENGINE = ReplacingMergeTree(emitted_seq)
PARTITION BY toYYYYMM(bucket_ts) ORDER BY (org_id, session_id, model, speed, bucket_ts);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.cli_logs (
  org_id UUID, received_at DateTime64(3, 'UTC'), event_ts DateTime64(3, 'UTC'),
  install_id String, daemon_id String, git_ai_version LowCardinality(String), repo_url String,
  level LowCardinality(String), kind LowCardinality(String), target String, message String, fields String,
  event_hash FixedString(64)   -- T16: SHA-256 hex of the event's canonical JSON; re-sent batches dedupe (CMP-014)
) ENGINE = ReplacingMergeTree(received_at) PARTITION BY toYYYYMM(event_ts) ORDER BY (org_id, event_ts, event_hash)
TTL toDateTime(received_at) + INTERVAL 30 DAY;

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_pr_snapshot (
  org_id UUID, repo_id UUID, pr_id UUID, head_sha String, snapshot_at DateTime64(3, 'UTC'),
  session_key String, agent LowCardinality(String), model LowCardinality(String),
  ai_lines UInt32, human_lines UInt32, untracked_lines UInt32
) ENGINE = ReplacingMergeTree(snapshot_at)
PARTITION BY toYYYYMM(snapshot_at) ORDER BY (org_id, pr_id, head_sha, session_key);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_pr_final (
  org_id UUID, repo_id UUID, pr_id UUID, outcome LowCardinality(String), merge_method LowCardinality(String),
  closed_at DateTime64(3, 'UTC'), session_key String, agent LowCardinality(String), model LowCardinality(String),
  peak_ai_lines UInt32, landed_ai_lines UInt32, rejected_ai_lines UInt32, landed_human_lines UInt32,
  computed_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(computed_at) ORDER BY (org_id, pr_id, session_key);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_pr (
  org_id UUID, repo_id UUID, pr_id UUID, number UInt32, author_person_id Nullable(UUID),
  state LowCardinality(String), merge_method LowCardinality(String), draft_seconds UInt32,
  opened_at DateTime64(3, 'UTC'), first_commit_at Nullable(DateTime64(3, 'UTC')),
  ready_for_review_at Nullable(DateTime64(3, 'UTC')), first_review_at Nullable(DateTime64(3, 'UTC')),
  approved_at Nullable(DateTime64(3, 'UTC')), merged_at Nullable(DateTime64(3, 'UTC')),
  closed_at Nullable(DateTime64(3, 'UTC')), additions UInt32, deletions UInt32,
  ai_share_landed Nullable(Float32), ai_share_peak Nullable(Float32), review_rounds UInt16,
  ci_failures UInt16, ci_reruns UInt16, updated_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(updated_at) ORDER BY (org_id, pr_id);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_pr_review (
  org_id UUID, repo_id UUID, pr_id UUID, review_id Int64, reviewer_person_id Nullable(UUID),
  state LowCardinality(String), submitted_at Nullable(DateTime64(3, 'UTC')),
  comment_count UInt16, ai_share_at_review Nullable(Float32), updated_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(updated_at) ORDER BY (org_id, review_id);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_pr_review_comment (
  org_id UUID, repo_id UUID, pr_id UUID, comment_id Int64, author_person_id Nullable(UUID),
  created_at DateTime64(3, 'UTC'), target_kind LowCardinality(String), target_session_key String,
  agent LowCardinality(String), model LowCardinality(String), is_reply UInt8, thread_resolved UInt8,
  updated_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(updated_at) ORDER BY (org_id, comment_id);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_check_run (
  org_id UUID, repo_id UUID, check_run_id Int64, head_sha String, pr_id Nullable(UUID),
  name String, conclusion LowCardinality(String), run_attempt UInt16,
  started_at Nullable(DateTime64(3, 'UTC')), completed_at Nullable(DateTime64(3, 'UTC')),
  updated_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(updated_at) ORDER BY (org_id, check_run_id);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_push (
  org_id UUID, repo_id UUID, push_id UUID, ref String, is_default_branch UInt8, forced UInt8,
  pusher_person_id Nullable(UUID), pushed_at DateTime64(3, 'UTC'), commit_count UInt32,
  updated_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(updated_at) ORDER BY (org_id, push_id);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_deployment (
  org_id UUID, repo_id UUID, deployment_id UUID, provider LowCardinality(String),
  environment String, is_production UInt8, sha String, status LowCardinality(String),
  created_at DateTime64(3, 'UTC'), succeeded_at Nullable(DateTime64(3, 'UTC')),
  commits_released UInt32, ai_lines_released UInt32, updated_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(updated_at) ORDER BY (org_id, deployment_id);

-- Source of % AI (D37). One row per (commit, origin kind, session).
-- commit_class is one of tracked, bot, untracked (09 §10 D3); merge and automation commits get no rows.
CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_landed_attribution (
  org_id UUID, repo_id UUID, commit_sha String, landed_at DateTime64(3, 'UTC'), pr_id Nullable(UUID),
  commit_class LowCardinality(String), author_person_id Nullable(UUID),
  origin_kind LowCardinality(String), session_key String, agent LowCardinality(String), model LowCardinality(String),
  lines UInt32, sloc UInt32, computed_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(computed_at)
PARTITION BY toYYYYMM(landed_at) ORDER BY (org_id, repo_id, commit_sha, origin_kind, session_key);

-- Copies of Postgres tables for Cube joins (D46), written by facts_sync (T30). is_deleted=1 removes a row.
CREATE TABLE IF NOT EXISTS {{CH_DB}}.repo_commits (
  org_id UUID, repo_id UUID, commit_sha String, author_email String, author_person_id Nullable(UUID),
  authored_at Nullable(DateTime64(3, 'UTC')), committed_at Nullable(DateTime64(3, 'UTC')), parent_count UInt16,
  landed UInt8, landed_at Nullable(DateTime64(3, 'UTC')), created_by_platform UInt8,
  tracking LowCardinality(String), tracking_source LowCardinality(String), bot_identity String,
  in_production_at Nullable(DateTime64(3, 'UTC')), first_pushed_at Nullable(DateTime64(3, 'UTC')),
  updated_at DateTime64(3, 'UTC'), is_deleted UInt8
) ENGINE = ReplacingMergeTree(updated_at, is_deleted) ORDER BY (org_id, repo_id, commit_sha);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.note_sessions (
  org_id UUID, commit_sha String, session_key String, agent LowCardinality(String), model LowCardinality(String),
  external_session_id String, human_author String, updated_at DateTime64(3, 'UTC'), is_deleted UInt8
) ENGINE = ReplacingMergeTree(updated_at, is_deleted) ORDER BY (org_id, commit_sha, session_key);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.note_ranges (
  org_id UUID, commit_sha String, file_path String, session_key String, start_line UInt32, end_line UInt32,
  updated_at DateTime64(3, 'UTC'), is_deleted UInt8
) ENGINE = ReplacingMergeTree(updated_at, is_deleted) ORDER BY (org_id, commit_sha, file_path, session_key, start_line);

-- OTel fact tables (04 §3.4). Filled by T18's materialized views from the gitai.otel_* tables; person_id is always NULL
-- (resolved at query time through dict_person_by_email).
CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_edit_decisions (
  org_id UUID, ts DateTime64(3, 'UTC'), email String, person_id Nullable(UUID), session_id String, repo_url String,
  tool LowCardinality(String), tool_name LowCardinality(String), decision LowCardinality(String),
  source LowCardinality(String), language LowCardinality(String), count UInt64
) ENGINE = MergeTree PARTITION BY toYYYYMM(ts) ORDER BY (org_id, tool, ts, session_id);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_cc_cost (
  org_id UUID, ts DateTime64(3, 'UTC'), email String, person_id Nullable(UUID), session_id String, repo_url String,
  tool LowCardinality(String), model LowCardinality(String), skill String, plugin String, mcp_server String,
  cost_usd Float64, input_tokens UInt64, output_tokens UInt64, cache_read_tokens UInt64, cache_creation_tokens UInt64
) ENGINE = MergeTree PARTITION BY toYYYYMM(ts) ORDER BY (org_id, tool, ts, session_id);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_active_time (
  org_id UUID, ts DateTime64(3, 'UTC'), email String, person_id Nullable(UUID), session_id String,
  tool LowCardinality(String), type LowCardinality(String), seconds Float64
) ENGINE = MergeTree PARTITION BY toYYYYMM(ts) ORDER BY (org_id, tool, ts, session_id);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_cc_api_errors (
  org_id UUID, ts DateTime64(3, 'UTC'), email String, session_id String, tool LowCardinality(String),
  model LowCardinality(String), status String, error String, attempt UInt16
) ENGINE = MergeTree PARTITION BY toYYYYMM(ts) ORDER BY (org_id, tool, ts, session_id);

-- Phase 2 tables (created now so the schema is complete).
CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_foundry_cost (
  org_id UUID, usage_date Date, subscription_id String, resource_group String, project String, deployment String,
  model LowCardinality(String), meter String, quantity Float64, cost Decimal(18, 6), currency LowCardinality(String),
  team_id Nullable(UUID), is_developer_tool UInt8, imported_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(imported_at)
PARTITION BY toYYYYMM(usage_date) ORDER BY (org_id, usage_date, subscription_id, deployment, meter);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_line_birth (
  org_id UUID, repo_id UUID, commit_sha String, landed_at DateTime64(3, 'UTC'), file_path String,
  origin_kind LowCardinality(String), session_key String, agent LowCardinality(String), model LowCardinality(String),
  author_person_id Nullable(UUID), lines UInt32
) ENGINE = MergeTree PARTITION BY toYYYYMM(landed_at) ORDER BY (org_id, repo_id, landed_at);

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_line_death (
  org_id UUID, repo_id UUID, origin_commit_sha String, origin_landed_at DateTime64(3, 'UTC'), file_path String,
  origin_kind LowCardinality(String), session_key String, agent LowCardinality(String), model LowCardinality(String),
  killed_by_commit String, killed_at DateTime64(3, 'UTC'), killer_person_id Nullable(UUID),
  cause LowCardinality(String), lines UInt32
) ENGINE = MergeTree PARTITION BY toYYYYMM(origin_landed_at) ORDER BY (org_id, repo_id, origin_landed_at);

-- Dimension dictionaries (04 §3.6), from the Postgres ch_dict_* views, refreshed every 4-5 minutes.
-- dict_person has no role: roles are per org (09 §10 G34, 04 §3.6).
CREATE DICTIONARY IF NOT EXISTS {{CH_DB}}.dict_person (
  id UUID, display_name String, primary_email String, active UInt8
) PRIMARY KEY id
SOURCE(POSTGRESQL(host '{{PG_HOST}}' port {{PG_PORT}} user '{{PG_USER}}' password '{{PG_PASSWORD}}' db '{{PG_DB}}' table 'ch_dict_person'))
LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 240 MAX 300);

CREATE DICTIONARY IF NOT EXISTS {{CH_DB}}.dict_person_by_email (
  email String, person_id UUID
) PRIMARY KEY email
SOURCE(POSTGRESQL(host '{{PG_HOST}}' port {{PG_PORT}} user '{{PG_USER}}' password '{{PG_PASSWORD}}' db '{{PG_DB}}' table 'ch_dict_person_by_email'))
LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 240 MAX 300);

CREATE DICTIONARY IF NOT EXISTS {{CH_DB}}.dict_team_members (
  org_id UUID, person_id UUID, team_ids Array(UUID)
) PRIMARY KEY org_id, person_id
SOURCE(POSTGRESQL(host '{{PG_HOST}}' port {{PG_PORT}} user '{{PG_USER}}' password '{{PG_PASSWORD}}' db '{{PG_DB}}' table 'ch_dict_person_teams'))
LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 240 MAX 300);

CREATE DICTIONARY IF NOT EXISTS {{CH_DB}}.dict_repo (
  id UUID, full_name String, url_normalized String, url_key String, default_branch String
) PRIMARY KEY id
SOURCE(POSTGRESQL(host '{{PG_HOST}}' port {{PG_PORT}} user '{{PG_USER}}' password '{{PG_PASSWORD}}' db '{{PG_DB}}' table 'ch_dict_repo'))
LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 240 MAX 300);

CREATE DICTIONARY IF NOT EXISTS {{CH_DB}}.dict_repo_by_url (
  url_key String, repo_id UUID
) PRIMARY KEY url_key
SOURCE(POSTGRESQL(host '{{PG_HOST}}' port {{PG_PORT}} user '{{PG_USER}}' password '{{PG_PASSWORD}}' db '{{PG_DB}}' table 'ch_dict_repo_by_url'))
LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 240 MAX 300);

-- Roles (users and passwords are created per environment by T42, not here).
CREATE ROLE IF NOT EXISTS gitai_reader;
GRANT SELECT ON {{CH_DB}}.* TO gitai_reader;
CREATE ROLE IF NOT EXISTS gitai_quarantine_admin;
GRANT SELECT, INSERT, ALTER DELETE ON {{CH_QUARANTINE_DB}}.* TO gitai_quarantine_admin;

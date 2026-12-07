# 04 — Data model

Conventions:
- Every org-owned table carries `org_id`. Since D63 a deployment serves several orgs: 09 §10 G34 lists the deployment-level tables without `org_id` (people are global, with `org_memberships`), the new tables, and Postgres row-level security. Since D64, 09 §10 G35 replaces `people.idp_subject` with `person_identities` and adds `oidc_providers`, `email_login_codes`, `org_email_domains`, `org_join_requests`, `orgs.directory_source` and `teams.source`; 09 §10 G36 settles jobs, schedules, audit rows, raw keys and uniqueness across orgs. 09 wins where this file differs.
- IDs are `uuid` (v7).
- Timestamps are `timestamptz`, stored in UTC.
- Commit SHAs are lowercase hex `text`, normalized on write.
- Repo URLs: store `repo_url` exactly as the CLI normalizes it: `https://host/path`, with credentials, port, `.git` and trailing `/` stripped, **case preserved**, taken from `origin` (or the first remote). See 05 Findings §5. Matching against git-host repos and OTel `vcs.repository.url.full` uses a case-insensitive comparison key (`url_key`).

## 1. Postgres (transactional)

<!-- diagram: data-01-postgres-er -->
```mermaid
erDiagram
  orgs ||--o{ org_memberships : "has members (D63)"
  people ||--o{ org_memberships : "belongs to"
  orgs ||--o{ org_entra_groups : "Entra groups (D63)"
  orgs ||--o{ org_email_domains : "allowed domains (D64)"
  orgs ||--o{ org_join_requests : "join requests (D64)"
  people ||--o{ org_join_requests : requests
  people ||--o{ person_identities : "signs in as (D64)"
  oidc_providers ||--o{ orgs : "sign-in for (D64)"
  people ||--o{ platform_role_grants : "platform roles (D63)"
  teams ||--o{ team_managers : "managed by (D63)"
  orgs ||--o{ teams : has
  people ||--o{ person_emails : "known as"
  teams ||--o{ team_members : has
  people ||--o{ team_members : "member of"
  people ||--o{ oauth_tokens : holds
  orgs ||--o{ api_keys : issues
  orgs ||--o{ git_installations : has
  git_installations ||--o{ repos : grants
  repos ||--o{ repo_commits : contains
  repos ||--o{ pull_requests : has
  repos ||--o{ pushes : receives
  pushes ||--o{ push_commits : carries
  repos ||--o{ check_runs : runs
  repos ||--o{ deployments : deploys
  deployments ||--o{ deployment_statuses : reports
  pull_requests ||--o{ pr_commits : includes
  pull_requests ||--o{ pr_landed_commits : produced
  pull_requests ||--o{ pr_events : timeline
  pull_requests ||--o{ pr_reviews : reviewed
  pull_requests ||--o{ pr_review_threads : discussed
  pr_review_threads ||--o{ pr_review_comments : contains
  people ||--o{ github_accounts : "linked as"
  notes ||--o{ note_versions : "versioned as"
  notes ||--o{ note_sessions : "parsed into"
  notes ||--o{ note_ranges : "parsed into"
  repo_commits }o--o| notes : "commit_sha (read across orgs, D63)"
  person_emails }o--o| repo_commits : "author_email"
  orgs ||--o{ jobs : queues
  orgs ||--o{ audit_log : records
  orgs ||--o{ settings : configures
  orgs ||--o{ repo_production_config : "production signal (D33)"
  repos ||--o| repo_production_config : overrides
  orgs ||--o{ client_installs : tracks
  people ||--o{ client_installs : runs
  orgs ||--o{ webhook_deliveries : receives
  teams |o--o{ teams : "parent of (D47)"
  people ||--o{ api_keys : "personal keys (D48)"
  repos ||--o{ repo_aliases : "also known as (D53)"
  orgs ||--o{ agent_identities : "bot list (D43)"

  notes {
    uuid org_id PK
    text commit_sha PK
    int current_version
    text content
    text parse_status
  }
  repo_commits {
    uuid org_id PK
    uuid repo_id PK
    text commit_sha PK
    bool landed
    bool created_by_platform
    text tracking
    text bot_identity
  }
  pull_requests {
    uuid id PK
    uuid repo_id
    int number
    text state
    text merge_method
  }
  pr_review_comments {
    bigint github_comment_id PK
    text path
    int line
    text target_kind
    text target_session_key
  }
  github_accounts {
    bigint github_user_id PK
    text login
    uuid person_id
    text link_source
  }
  note_ranges {
    text commit_sha
    text file_path
    text session_key
    int start_line
    int end_line
  }
  jobs {
    uuid id PK
    text kind
    text status
    text waiting_on
    timestamptz deadline
  }
```
PNG: [diagrams/png/data-01-postgres-er.png](diagrams/png/data-01-postgres-er.png)

### 1.1 Identity
> **Superseded in part by 09 §10 G34, G35 and G36.** `people`, `person_emails` (key `email`), `github_accounts` (key `github_user_id`), `web_sessions`, the `oauth_*` tables and `install_nonces` are deployment-level, without `org_id`. `people` has no `role` and no `idp_subject`: roles live in `org_memberships`, sign-in identities in `person_identities`. `orgs` gains `slug`, `is_default`, `directory_source`, `oidc_provider_id` and the email-code flags. Build from 09, not from the block below.

```sql
orgs(id, name, created_at)

people(id, org_id, display_name, primary_email, idp_subject UNIQUE, role  -- member|manager|admin
       , active bool, created_at)
person_emails(org_id, email PK(org_id,email), person_id, source)  -- git|idp|otel|manual
teams(id, org_id, name, idp_group_id NULL, parent_team_id NULL REFERENCES teams)  -- D47
team_members(team_id, person_id, PK(team_id, person_id))

api_keys(id, org_id, name, key_hash, principal_type  -- service|ci|personal (D48)
         , person_id NULL,  -- set for personal keys; Cube scopes person-level members to it (D41)
         scopes text[],     -- personal keys: {analyze:read}
         created_by, created_at, expires_at NULL,  -- personal keys default 90 days
         last_used_at, revoked_at)

oauth_device_codes(device_code_hash PK, user_code UNIQUE, org_id, person_id NULL,
                   status  -- pending|approved|denied|expired
                   , expires_at, interval_s, created_at)
oauth_tokens(id, org_id, person_id, access_hash, refresh_hash, access_expires_at,
             refresh_expires_at, client_info jsonb, revoked_at, created_at)
install_nonces(nonce_hash PK, org_id, person_id, expires_at, used_at)
```
```sql
github_accounts(org_id, github_user_id bigint, login text, person_id NULL,
                link_source  -- saml|commit_email|user_oauth|manual
                , linked_at, PRIMARY KEY (org_id, github_user_id))
```
- The primary email is canonical: the Entra email for `entra` orgs (D31), the verified sign-in email otherwise (D64). An email equal to a person's primary email auto-links (case-insensitive).
- Unknown emails (git authors, OTel) create a `person_emails` row with `person_id = NULL`. Admins merge them in the UI.
- GitHub activity tables store `github_user_id`. The person is resolved through `github_accounts`, so links added later apply retroactively.

### 1.2 Notes
```sql
notes(org_id, commit_sha, current_version int, content text, content_sha256,
      parse_status  -- ok|failed|legacy
      , schema_version text, updated_at,
      PRIMARY KEY (org_id, commit_sha))

note_versions(org_id, commit_sha, version int, content text, content_sha256,
              uploaded_by_principal uuid, principal_type  -- user|service
              , source  -- client|server_reconcile|migration
              , created_at, PRIMARY KEY (org_id, commit_sha, version))
```
- Upsert rule: if `content_sha256` equals the current version, do nothing (idempotent replay). Otherwise insert a new version and update `notes`.
- Current version: newest wins, except when `repo_commits.created_by_platform = true`. For those commits a `server_reconcile` version wins over a later `client` version (D9).

```sql
note_sessions(org_id, commit_sha, session_key text,  -- git-ai session_id as in the attestation, e.g. "s_" + 14 hex
              agent text, model text, external_session_id text NULL,  -- e.g. Claude Code session UUID (= OTel session.id)
              human_author text NULL, prompt_cas_hash text NULL,
              PRIMARY KEY (org_id, commit_sha, session_key))

note_ranges(org_id, commit_sha, file_path text, session_key text,
            start_line int, end_line int)          -- inclusive, commit-local numbering
  INDEX (org_id, commit_sha, file_path)
```
- Filled by parsing the note with the pinned `git-ai` crate (format: `reference/git_ai_standard_v3.0.0.md`, §1.2).
- Lines with no range entry are human.

### 1.3 CAS
```sql
cas_objects(org_id, hash PK(org_id,hash), size_bytes, blob_key, metadata jsonb,
            uploaded_by, created_at)
```
Blob path: `cas/<org_id>/<hash[0:2]>/<hash>`.

### 1.4 Git host model
```sql
git_installations(id, org_id, provider  -- github|gitlab|...
                  , external_id, account_login, created_at)
repos(id, org_id, installation_id, provider, external_id, url_normalized UNIQUE,
      default_branch, private bool, archived bool, mirror_path, last_fetched_at)

repo_commits(org_id, repo_id, commit_sha, author_email, author_person_id NULL,
             committer_email, authored_at, committed_at, parent_count smallint,
             landed bool, landed_at NULL, created_by_platform bool,  -- squash/rebase output
             tracking  -- tracked|pending|untracked|bot|merge|automation (07 §1.1)
             , tracking_source  -- client|server NULL
             , bot_identity text NULL  -- matched agent identity for class bot (D43)
             , pending_since NULL,
             PRIMARY KEY (org_id, repo_id, commit_sha))
  INDEX (org_id, commit_sha)  -- note → repos lookup

pull_requests(id, org_id, repo_id, number, external_id, author_person_id NULL,
              title, base_ref, head_ref, state  -- open|closed|merged
              , merge_method  -- merge|squash|rebase NULL
              , merge_commit_sha NULL, opened_at, closed_at, merged_at,
              UNIQUE (repo_id, number))
pr_commits(pr_id, commit_sha, position int, PRIMARY KEY (pr_id, commit_sha))
pr_landed_commits(pr_id, commit_sha)           -- commits the PR landed on base: the merge's new commits (squash/rebase) or the PR's own commits (merge commit, D36)

repo_aliases(org_id, url_key text, repo_id, source  -- fork|redirect|manual (D53)
             , created_at, PRIMARY KEY (org_id, url_key))
agent_identities(org_id, id, match_kind  -- author_email|committer_email|login|trailer (D43)
                 , pattern text, agent text,  -- e.g. claude-code-action, copilot-coding-agent
                 source  -- upstream|github|manual
                 , enabled bool)
```
Additions to `pull_requests`: `draft bool`, `author_github_user_id`, `additions`, `deletions`, `changed_files`, `first_commit_at`, `ready_for_review_at`, `first_review_at`, `approved_at`, `labels text[]`, `head_repo_full_name` (fork PRs).

```sql
pushes(id, org_id, repo_id, delivery_id UNIQUE, ref, before_sha, after_sha, forced bool,
       pusher_github_user_id, commit_count int, distinct_commit_count int, pushed_at)
push_commits(push_id, commit_sha)

pr_events(id, org_id, pr_id, action text,  -- opened|edited|ready_for_review|converted_to_draft|
                                           -- synchronize|review_requested|labeled|closed|reopened|...
          actor_github_user_id, payload_subset jsonb, occurred_at)

pr_reviews(org_id, github_review_id bigint PK, pr_id, reviewer_github_user_id,
           state  -- approved|changes_requested|commented|dismissed
           , commit_id text, body text, submitted_at, dismissed_at NULL)

pr_review_threads(org_id, github_thread_id text PK, pr_id, path, line int, side text,
                  resolved bool, resolved_by_github_user_id NULL, resolved_at NULL)

pr_review_comments(org_id, github_comment_id bigint PK, pr_id, review_id NULL, thread_id NULL,
                   author_github_user_id, path, commit_id, line int NULL, original_line int NULL,
                   side text, in_reply_to NULL, body text, created_at, updated_at,
                   -- attribution of the commented line (computed by worker):
                   target_origin_commit NULL, target_kind  -- ai|human|untracked|unknown
                   , target_session_key NULL)

check_runs(org_id, github_check_run_id bigint PK, repo_id, head_sha, name, app_slug,
           status, conclusion, started_at, completed_at, check_suite_id, workflow_run_id NULL,
           run_attempt int NULL)

deployments(id uuid PK, org_id, repo_id, provider  -- github_deployments|release_tag|branch|api
            , external_id text NULL,  -- GitHub deployment id, tag name, push id, or caller-supplied id
            sha, ref, environment, is_production bool, actor_github_user_id NULL, created_at, succeeded_at NULL,
            UNIQUE (org_id, provider, external_id))
deployment_statuses(org_id, github_status_id bigint PK, deployment_id, state, created_at)  -- github provider only
repo_production_config(org_id, repo_id NULL,  -- NULL = org default
                       provider, params jsonb,  -- e.g. {"tag_pattern":"v*"} / {"branch":"release"}
                       UNIQUE NULLS NOT DISTINCT (org_id, repo_id))

-- on repo_commits: + in_production_at NULL, + first_pushed_at NULL
```
- Production environments are configured through the `production_environments` setting (default `["production","prod"]`).
- `body` fields follow `retention_days.review_bodies` (D42, OPEN).

### 1.5 Jobs and webhooks
> **Superseded in part by 09 §10 G36 item 5.** `jobs.org_id` and `job_schedules.org_id` are nullable (NULL = deployment-level job); the dedupe index is `UNIQUE NULLS NOT DISTINCT (org_id, dedupe_key)`; `job_schedules` has a surrogate key and `UNIQUE NULLS NOT DISTINCT (org_id, name)`; there are 31 job kinds.

```sql
jobs(id, org_id, kind text, dedupe_key text NULL UNIQUE WHERE status IN ('queued','running','parked'),
     payload jsonb, status  -- queued|running|parked|done|failed
     , priority smallint, attempts int, max_attempts int, run_after timestamptz,
     waiting_on text NULL,  -- e.g. 'note:<sha>' for parked jobs
     deadline timestamptz NULL, last_error text, created_at, updated_at)
  INDEX (status, priority DESC, run_after)

webhook_deliveries(id, provider, delivery_id UNIQUE, event, payload jsonb, received_at)  -- 14d retention via daily delete job (no partitioning, D35)
```
- Job kinds: `repo_sync`, `github_backfill`, `push_record`, `landed_scan`, `pr_upsert`, `pr_snapshot`, `reconcile_sync`, `reconcile_merge`, `pr_final`, `review_upsert`, `review_comment_upsert`, `check_upsert`, `deployment_upsert`, `production_mark` (D33), `identity_sync`, `facts_sync`, `note_arrived`, `sweep`, `line_lifecycle` (P2), `backfill_lifecycle` (P2), `otel_quarantine_replay` (D34), `attribution_fact` (D37), `person_erasure` (D42), `foundry_cost_import` (P2, F17).
- When a note arrives, run `UPDATE jobs SET status='queued' WHERE waiting_on = 'note:'||sha`.

### 1.6 Admin
> **Superseded in part by 09 §10 G34 and G36.** `audit_log.org_id` is nullable (NULL = platform action); `agent_identities.org_id` is nullable (NULL = deployment-wide); `otel_sources` is deployment-level; settings resolve through `deployment_settings` and locks. New tables: `org_memberships`, `org_entra_groups`, `team_managers`, `platform_role_grants`, `deployment_settings`, `org_disabled_agent_identities`.

```sql
audit_log(id, org_id, actor_person_id, action, target, details jsonb, at)
client_installs(org_id, install_id, person_id NULL, git_ai_version, os, last_seen_at,
                last_metrics_at, last_notes_at)   -- from upload headers/attrs; feeds coverage/health
otel_sources(org_id, service_name text, status text,  -- pending | onboarded (D34)
             allow_list jsonb,          -- attribute keys kept, per signal (metrics/logs/traces)
             person_attribute text NULL, -- e.g. user.email
             cost_source text NULL,      -- otel | gitai_token_usage (D11)
             first_seen_at, onboarded_at NULL, replayed_at NULL,
             PRIMARY KEY (org_id, service_name))
  -- pending rows are created by a sweep over otel_quarantine (new service.name seen)
settings(org_id, key, value jsonb, PRIMARY KEY (org_id, key))
  -- keys include: per_person_views (bool, default false; D14/D22), min_team_size (int, default 5),
  --               production_environments (text[], default ["production","prod"]),
  --               github_backfill_days (int, default 540 = 18 months; D45),
  --               prompt_exclusion_patterns (text[]; D25), untracked_grace_hours (int, default 24),
  --               late_note_reconcile_days (int, default 30; D57),
  --               seat_costs (jsonb: {product, monthly_price, licence_group_id}[]; D44),
  --               retention_days.{transcripts,review_bodies,raw_uploads,quarantine,...} (D42, D60),
  --               leaver_processing_days (int 1–60 or null = never, default 30; D60),
  --               low_coverage_threshold (default 0.8; 07 M03)
```

## 2. Object store
| Prefix | Contents |
|---|---|
| `raw/<org_id>/<kind>/<yyyy>/<mm>/<dd>/<batch-id>.json.gz` (09 §10 G36 item 10); held uploads of people awaiting approval under `raw/pending/<person_id>/<kind>/…` (G35 item 8) | Every metrics, notes and logs upload batch (and held OTLP, CAS and bundle uploads), written before the api acknowledges it (D52). Used to replay into ClickHouse after a restore. Retention `retention_days.raw_uploads` (default 35). |
| `cas/` | CAS objects (JSON). Immutable. Azure Blob container `cas`. |
| `backups/clickhouse/` | ClickHouse backups |
| `exports/` | (P2) dashboard exports and bundles |
| `foundry/` | (P2) Azure Cost Management exports for Foundry (F17) |

## 3. ClickHouse (analytics)

How data moves from source to Cube:

<!-- diagram: data-02-lineage -->
```mermaid
flowchart LR
  subgraph SRC["Sources"]
    MU["/worker/metrics/upload"]
    BL[("Blob raw/<br/>(every batch, D52)")]
    LU["/worker/logs/upload"]
    OT["OTel Collector"]
    WK["worker jobs"]
    PGs[("PostgreSQL<br/>people, teams, repos, PRs, reviews,<br/>checks, deployments, repo_commits")]
  end
  subgraph CHs["ClickHouse"]
    RAW["gitai_events_raw"]
    FC["fact_committed / fact_rewrite_committed"]
    FK["fact_checkpoint"]
    FT["fact_token_usage<br/>(ReplacingMergeTree)"]
    FS["fact_session_events<br/>(transcripts)"]
    OL["otel_logs / otel_metrics_* / otel_traces"]
    QZ["otel_quarantine.*<br/>(tools not onboarded, unfiltered,<br/>admin-only, D34)"]
    FO["fact_edit_decisions, fact_cc_cost,<br/>fact_active_time, fact_cc_api_errors"]
    FP["fact_pr_snapshot / fact_pr_final"]
    FA["fact_landed_attribution<br/>(source of % AI, D37)"]
    PC["repo_commits, note_sessions,<br/>note_ranges (copies, D46)"]
    FF["fact_foundry_cost (P2)"]
    FG["fact_pr, fact_pr_review, fact_pr_review_comment,<br/>fact_check_run, fact_push, fact_deployment"]
    FL["fact_line_birth / fact_line_death (P2)"]
    CL["cli_logs"]
    DIC["dictionaries<br/>person, team, repo"]
  end
  CUBE["Cube<br/>public_v1_* + internal cubes"]
  MU -- "api decoder" --> RAW
  MU -- "api decoder" --> FC
  MU -- "api decoder" --> FK
  MU -- "api decoder" --> FT
  MU -- "api decoder + exclusion (D25)" --> FS
  LU --> CL
  MU -- "before ack" --> BL
  BL -. "replay after restore" .-> RAW
  OT -- "onboarded: allow-list" --> OL
  OT -- "not onboarded" --> QZ
  QZ -- "otel_quarantine_replay<br/>(allow-list applied)" --> OL
  OL -- "materialized views" --> FO
  WK --> FP
  WK -- "attribution_fact" --> FA
  PGs -- "facts_sync (D46)" --> PC
  AZC["Azure Cost Management<br/>export (P2, F17)"] --> FF
  WK --> FL
  PGs -- "facts_sync (D32)" --> FG
  FG --> CUBE
  PGs -- "refresh 5 min" --> DIC
  FC --> CUBE
  FK --> CUBE
  FT --> CUBE
  FS --> CUBE
  FO --> CUBE
  FP --> CUBE
  FA --> CUBE
  PC --> CUBE
  FF --> CUBE
  FL --> CUBE
  DIC --> CUBE
```
PNG: [diagrams/png/data-02-lineage.png](diagrams/png/data-02-lineage.png)

All tables use `MergeTree`-family engines, are partitioned by month and ordered as shown.

### 3.1 git-ai events
```sql
gitai_events_raw(org_id UUID, received_at DateTime64(3), event_ts DateTime, event_id UInt16,
                 install_id String, person_id Nullable(UUID), repo_url String,
                 attrs String /*JSON*/, values String /*JSON*/)
  ORDER BY (org_id, event_id, event_ts)    TTL received_at + INTERVAL 400 DAY
```
Typed fact tables are filled by the api decoder (not by materialized views, because the decoding is positional). Columns come from the position tables in 05:
```sql
fact_committed(org_id, event_ts, person_id, repo_id, commit_sha, tool, model,
               human_additions, ai_additions, ai_accepted, ... )   -- one row per tool/model entry
  ORDER BY (org_id, repo_id, event_ts)
fact_rewrite_committed(...)  -- same shape, + rewrite kind
fact_checkpoint(org_id, event_ts, checkpoint_ts, person_id, repo_url, branch, base_commit_sha,
                session_id, external_session_id, trace_id, tool, model, file_path,
                kind,  -- human|ai_agent|ai_tab|known_human
                lines_added, lines_deleted, lines_added_sloc, lines_deleted_sloc,
                edit_kind, checkpoint_type)            -- one row per file per checkpoint
fact_agent_usage(...)
fact_session_events(org_id, event_ts, session_id, external_session_id, parent_session_id,
                    tool, repo_url, external_event_id, external_parent_event_id,
                    external_tool_use_id, trace_id, raw_json String)   -- the transcript store (F3)
  ENGINE = ReplacingMergeTree ORDER BY (org_id, session_id, external_event_id)
  -- raw_json emptied at ingest for repos on the prompt exclusion list (D25)
  -- TTL from retention_days.transcripts (D42, OPEN); readable only by the session owner, org admins and platform superusers (D41, D63)
fact_token_usage(org_id, session_id, model, speed, bucket_ts, emitted_seq,
                 input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                 total_tokens, reasoning_output_tokens, est_cost_micro_usd, tool, repo_id, person_id ...)
  ENGINE = ReplacingMergeTree(emitted_seq) ORDER BY (org_id, session_id, model, speed, bucket_ts)
```
Query `fact_token_usage` with `FINAL`, or use an `argMax` view. For Claude Code sessions, cost comes from OTel (D11). Filter with `tool != 'claude_code'` when summing cost.

### 3.2 PR funnel (written by the worker)
```sql
fact_pr_snapshot(org_id, repo_id, pr_id, head_sha, snapshot_at,
                 session_key, agent, model, ai_lines UInt32, human_lines, untracked_lines)
  ORDER BY (org_id, pr_id, snapshot_at)
fact_pr_final(org_id, repo_id, pr_id, outcome  -- merged|closed
              , merge_method, closed_at, session_key, agent, model,
              peak_ai_lines, landed_ai_lines, rejected_ai_lines, landed_human_lines)
  ENGINE = ReplacingMergeTree ORDER BY (org_id, pr_id, session_key)
```

### 3.2b GitHub activity facts (copied by the worker from Postgres, D32)
```sql
fact_pr(org_id, repo_id, pr_id, number, author_person_id, state, merge_method, draft_seconds,
        opened_at, first_review_at, approved_at, merged_at, closed_at, additions, deletions,
        ai_share_landed Float32, ai_share_peak Float32, review_rounds UInt16,
        ci_failures UInt16, ci_reruns UInt16)
  ENGINE = ReplacingMergeTree(updated_at) ORDER BY (org_id, pr_id)
fact_pr_review(org_id, repo_id, pr_id, review_id, reviewer_person_id, state, submitted_at,
               comment_count UInt16, ai_share_at_review Float32)
fact_pr_review_comment(org_id, repo_id, pr_id, comment_id, author_person_id, created_at,
                       target_kind, target_session_key, agent, model, is_reply UInt8, thread_resolved UInt8)
fact_check_run(org_id, repo_id, head_sha, pr_id Nullable, name, conclusion, run_attempt,
               started_at, completed_at)
fact_push(org_id, repo_id, ref, is_default_branch UInt8, forced UInt8, pusher_person_id, pushed_at, commit_count)
fact_deployment(org_id, repo_id, deployment_id, environment, is_production UInt8, sha,
                status, created_at, succeeded_at Nullable, commits_released UInt32, ai_lines_released UInt32)
```
`person_id` columns are filled through `github_accounts` at copy time and recomputed by `facts_sync` when links change.

### 3.2c Landed attribution (written by the worker, D37) — the source of % AI
```sql
fact_landed_attribution(org_id, repo_id, commit_sha, landed_at, pr_id Nullable(UUID),
                        commit_class,  -- tracked|bot|untracked (a merge with conflict-resolution lines is classed by its note)
                        author_person_id Nullable(UUID), origin_kind,  -- ai|human|untracked
                        session_key, agent, model,  -- '' for human and untracked
                        lines UInt32, sloc UInt32, computed_at)
  ENGINE = ReplacingMergeTree(computed_at) ORDER BY (org_id, repo_id, commit_sha, origin_kind, session_key)
```
One row per (commit, origin kind, session). Recomputed when the commit's note or class changes; rows of un-landed commits (force-push) are deleted. Computation: 03 §3.7.

### 3.2d Postgres copies for Cube joins (`facts_sync`, D46)
`repo_commits`, `note_sessions` and `note_ranges` are copied to ClickHouse tables of the same name (ReplacingMergeTree on `updated_at`), so every Cube model reads only ClickHouse.

### 3.2e Foundry cost (P2, F17)
```sql
fact_foundry_cost(org_id, usage_date Date, subscription_id, resource_group, project, deployment,
                  model, meter, quantity Float64, cost Decimal(18,6), currency, team_id Nullable(UUID),
                  is_developer_tool UInt8)
```

### 3.3 Line lifecycle (P2)
```sql
fact_line_birth(org_id, repo_id, commit_sha, landed_at, file_path, origin_kind  -- ai|human|untracked
                , session_key, agent, model, author_person_id, lines UInt32)
  ORDER BY (org_id, repo_id, landed_at)
fact_line_death(org_id, repo_id, origin_commit_sha, origin_landed_at, file_path, origin_kind,
                session_key, agent, model, killed_by_commit, killed_at, killer_person_id,
                cause  -- human_edit|ai_edit|revert|file_delete
                , lines UInt32)
  ORDER BY (org_id, repo_id, origin_landed_at)
```
Survival view: births grouped by `toMonday(landed_at)`, joined to deaths where `killed_at < landed_at + h` for h ∈ {7, 30, 90} days.

### 3.4 OTel (created by the collector's ClickHouse exporter)
`otel_logs`, `otel_metrics_sum`, `otel_metrics_gauge`, `otel_metrics_histogram`, `otel_metrics_exponential_histogram`, `otel_metrics_summary`, `otel_traces`. Use the exporter's default schema and set a TTL of 90 days (D23). The heading reflects the original design: the tables are now created by the schema migrations (T04, with the exporter's DDL) and the exporter runs with `create_schema: false` (09 §10 G11). These tables hold every OTLP source (D34). Each materialized view filters on `ServiceName`, so adding a tool means adding its views (or `UNION` branches) into the same `fact_*` tables with a `tool` column.

**Quarantine (D34):** database `otel_quarantine` with the same five tables and schema, written by the collector for any `service.name` not onboarded. TTL 90 days. Access: an admin-only ClickHouse role; the Cube and api users have no grant. The routing and allow-lists live in the collector config (`deploy/otel-collector`), so onboarding is a config change plus a deploy. Onboarding also registers the tool in Postgres `otel_sources(org_id, service_name, status pending|onboarded, allow_list jsonb, onboarded_at)` and enqueues `otel_quarantine_replay`, which runs `INSERT … SELECT` with the allow-list applied (`mapFilter` on attribute maps) into the main tables, then deletes the replayed rows from quarantine.

Projections, as materialized views:
```sql
fact_edit_decisions(org_id, ts, email, person_id, session_id, repo_url, tool_name, decision, source, language, count)
fact_cc_cost(org_id, ts, email, person_id, session_id, repo_url, model, skill, plugin, mcp_server, cost_usd, tokens_by_type...)
fact_active_time(org_id, ts, email, person_id, session_id, type, seconds)
fact_cc_api_errors(org_id, ts, email, session_id, model, status, error, attempt)
```
`person_id` is resolved at query time through the dictionary (§3.6), so emails merged later are attributed correctly.

### 3.5 CLI logs
`cli_logs(org_id, received_at, install_id, repo_url, level, kind, target, message, fields String)` with TTL 30 days.

### 3.6 Dimensions (ClickHouse dictionaries, sourced from Postgres, refreshed every 5 min)
`dict_person_by_email`, `dict_person`, `dict_team_members`, `dict_repo_by_url`, `dict_repo`. People are deployment-wide, so person dictionaries stay keyed by email or person id (without a role); team dictionaries are keyed by `(org_id, team_id)` (09 §10 G34 item 11).

## 4. Cube models (MVP)

**Required for CLI compatibility (D26):** the `public_v1_*` cubes and members listed in 05 §8, with exactly those names:
- `public_v1_sessions`, `public_v1_token_usage`, `public_v1_session_models`, `public_v1_pr_sessions`, `public_v1_normalized_events`
- `public_v1_user_status`, `public_v1_pull_requests`, `public_v1_production_hunks`, `public_v1_ai_checkpoint_events`, `public_v1_repos`

`/api/cube/load` must block until results are ready (no "Continue wait" polling) and return the top-level `data` array.

`public_v1_normalized_events` is a normalization of `fact_session_events.raw_json` per agent format (event_kind, tool, text, tool_input, tool_output …). Start with Claude Code; add other agents as needed.

Internal cubes for the dashboard:
| Cube | Source | Key measures and dimensions |
|---|---|---|
| `Commits` | `fact_landed_attribution` + `repo_commits` (ClickHouse copy) | 07 M01–M05: % AI, landed AI lines, coverage, agent-authored share; by repo, team, agent, model, week. M06 (commit-time %, from `fact_committed`) as a diagnostic |
| `PullRequests` | `fact_pr_final` + `pull_requests` | AI % landed, review rejection rate, PRs closed without merge |
| `Funnel` | edit decisions + checkpoint + committed + pr_final | stages 0–3 |
| `Cost` | `fact_cc_cost` ∪ `fact_token_usage` (non-Claude), seat costs, `fact_foundry_cost` (P2) | 07 M30–M33: API-equivalent cost (labelled as such), allocated seat cost, Foundry spend; by tool, model, team, skill and MCP |
| `Sessions` | `note_sessions` (ClickHouse copy) + OTel | 07 M40–M43: active users, active time, sessions that write no code, adoption week |
| `Survival` (P2) | line birth and death | survival at 7, 30 and 90 days, AI vs human, causes of death |
| `Reviews` | `fact_pr`, `fact_pr_review`, `fact_pr_review_comment` | time to first review, review rounds, change-request rate, comments per 100 lines, comments on AI vs human lines, rubber-stamp rate; by AI-share band |
| `Delivery` | `fact_pr`, `fact_check_run`, `fact_deployment`, `fact_push` | cycle time, CI failure and rerun rate, lead time to production, change-failure rate, force-push rate; by AI-share band |

Where possible, build the internal cubes on top of the `public_v1_*` cubes. Every measure implements a metric from 07 (D40), and every cube reads only ClickHouse (D46).

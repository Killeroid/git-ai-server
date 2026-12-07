-- T04: every Postgres table, view and role of the system (09 section 3.1). Later tasks only add (09 section 3.3, 10 A8).
-- Applied by `gitai-api migrate` as the schema owner (MIGRATE_DATABASE_URL, 09 section 10 G24).

CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$;

-- 1. Identity -------------------------------------------------------------
-- Deployment-level tables (no org_id, no row-level security): orgs, oidc_providers, people, person_identities, person_emails,
-- github_accounts, web_sessions, oauth_*, install_nonces, signing_keys, otel_sources, email_login_codes,
-- platform_role_grants, deployment_settings, org_email_domains (09 section 10 G34 item 2, G35, G36 item 7).
CREATE TABLE oidc_providers (
  id text PRIMARY KEY CHECK (id ~ '^[a-z0-9-]{3,40}$'), name text NOT NULL,
  issuer_url text NOT NULL, client_id text NOT NULL, client_secret_enc bytea NULL,
  scopes text NOT NULL DEFAULT 'openid email profile', email_claim text NOT NULL DEFAULT 'email',
  trust_email bool NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE orgs (
  id uuid PRIMARY KEY, name text NOT NULL, slug text NOT NULL UNIQUE,
  is_default boolean NOT NULL DEFAULT false,
  entra_admin_group_id text NULL, entra_manager_group_id text NULL, team_group_prefix text NULL,
  directory_source text NOT NULL DEFAULT 'manual' CHECK (directory_source IN ('entra','manual')),
  oidc_provider_id text NULL REFERENCES oidc_providers(id),
  email_code_enabled boolean NOT NULL DEFAULT false, email_code_for_admins boolean NOT NULL DEFAULT false,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX orgs_one_default ON orgs (is_default) WHERE is_default;
CREATE INDEX orgs_oidc_provider ON orgs (oidc_provider_id);

CREATE TABLE people (
  id uuid PRIMARY KEY,
  display_name text NOT NULL, primary_email text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  deactivated_at timestamptz NULL,   -- set by T10 when active becomes false (09 section 10 G31)
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX people_email ON people (lower(primary_email));

CREATE TABLE person_identities (
  provider text NOT NULL, subject text NOT NULL,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (provider, subject));
CREATE INDEX person_identities_person ON person_identities (person_id);

CREATE TABLE email_login_codes (
  id uuid PRIMARY KEY, email text NOT NULL, code_hash text NOT NULL,
  expires_at timestamptz NOT NULL, attempts int NOT NULL DEFAULT 0, used_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE person_emails (
  email text PRIMARY KEY CHECK (email = lower(email)),
  person_id uuid NULL REFERENCES people(id) ON DELETE SET NULL,
  source text NOT NULL CHECK (source IN ('git','idp','otel','manual')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX person_emails_person ON person_emails (person_id);

CREATE TABLE teams (
  id uuid PRIMARY KEY, org_id uuid NOT NULL, name text NOT NULL, idp_group_id text NULL,
  parent_team_id uuid NULL REFERENCES teams(id) ON DELETE SET NULL,
  source text NOT NULL DEFAULT 'entra' CHECK (source IN ('entra','manual')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, idp_group_id));
CREATE INDEX teams_parent ON teams (parent_team_id);

CREATE TABLE team_members (
  org_id uuid NOT NULL,
  team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (team_id, person_id));
CREATE INDEX team_members_person ON team_members (person_id);

CREATE TABLE team_managers (
  org_id uuid NOT NULL, team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('entra','manual')),
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (team_id, person_id));
CREATE INDEX team_managers_person ON team_managers (person_id);

CREATE TABLE org_entra_groups (
  org_id uuid NOT NULL REFERENCES orgs(id), group_id text NOT NULL,
  priority int NOT NULL DEFAULT 100, updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, group_id));

CREATE TABLE org_memberships (
  org_id uuid NOT NULL REFERENCES orgs(id), person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('member','manager','admin')),
  role_source text NOT NULL CHECK (role_source IN ('entra','manual')),
  is_home bool NOT NULL DEFAULT false,
  home_source text NOT NULL DEFAULT 'entra' CHECK (home_source IN ('entra','manual')),
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, person_id));
CREATE UNIQUE INDEX org_memberships_one_home ON org_memberships (person_id) WHERE is_home;
CREATE INDEX org_memberships_person ON org_memberships (person_id);

CREATE TABLE org_email_domains (
  domain text PRIMARY KEY CHECK (domain = lower(domain)), org_id uuid NOT NULL REFERENCES orgs(id),
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX org_email_domains_org ON org_email_domains (org_id);

CREATE TABLE org_join_requests (
  id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES orgs(id),
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('pending','approved','rejected','expired')), requested_at timestamptz NOT NULL,
  decided_by uuid NULL, decided_at timestamptz NULL, reason text NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX org_join_requests_org ON org_join_requests (org_id, status);
CREATE INDEX org_join_requests_person ON org_join_requests (person_id);

CREATE TABLE platform_role_grants (
  id uuid PRIMARY KEY, person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('superuser','operator','analyst')), org_ids uuid[] NULL,
  source text NOT NULL CHECK (source IN ('entra','manual','env')), granted_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX platform_role_grants_person ON platform_role_grants (person_id);

CREATE TABLE deployment_settings (
  key text PRIMARY KEY, value jsonb NOT NULL, locked bool NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE api_keys (
  id uuid PRIMARY KEY, org_id uuid NULL,   -- NULL only for the bootstrap service key (09 section 10 G39 item 5)
  name text NOT NULL,
  key_hash text NOT NULL UNIQUE, key_prefix text NOT NULL,
  principal_type text NOT NULL CHECK (principal_type IN ('service','ci','personal')),
  is_bootstrap boolean NOT NULL DEFAULT false,
  person_id uuid NULL REFERENCES people(id) ON DELETE CASCADE,
  scopes text[] NOT NULL DEFAULT '{}',
  created_by uuid NULL REFERENCES people(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NULL,
  last_used_at timestamptz NULL, revoked_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((principal_type = 'personal') = (person_id IS NOT NULL)),
  CHECK (org_id IS NOT NULL OR (is_bootstrap AND principal_type = 'service')));
CREATE INDEX api_keys_person ON api_keys (person_id);
CREATE INDEX api_keys_created_by ON api_keys (created_by);

CREATE TABLE oauth_device_codes (
  device_code_hash text PRIMARY KEY, user_code text NOT NULL UNIQUE,
  person_id uuid NULL REFERENCES people(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','expired')),
  expires_at timestamptz NOT NULL, interval_s int NOT NULL DEFAULT 5,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX oauth_device_codes_person ON oauth_device_codes (person_id);

CREATE TABLE oauth_tokens (
  id uuid PRIMARY KEY,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  access_hash text NOT NULL UNIQUE, refresh_hash text NOT NULL UNIQUE,
  access_expires_at timestamptz NOT NULL, refresh_expires_at timestamptz NOT NULL,
  client_info jsonb NOT NULL DEFAULT '{}', revoked_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX oauth_tokens_person ON oauth_tokens (person_id);

CREATE TABLE install_nonces (
  nonce_hash text PRIMARY KEY,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL, used_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX install_nonces_person ON install_nonces (person_id);

CREATE TABLE github_accounts (
  github_user_id bigint PRIMARY KEY, login text NOT NULL,
  person_id uuid NULL REFERENCES people(id) ON DELETE SET NULL,
  link_source text NULL CHECK (link_source IN ('saml','commit_email','user_oauth','manual')),
  linked_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX github_accounts_person ON github_accounts (person_id);
CREATE INDEX github_accounts_login ON github_accounts (lower(login));

CREATE TABLE web_sessions (
  id_hash text PRIMARY KEY,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  revoked_at timestamptz NULL, user_agent text NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX web_sessions_person ON web_sessions (person_id);

CREATE TABLE oauth_link_states (
  state_hash text PRIMARY KEY,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('github')),
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX oauth_link_states_person ON oauth_link_states (person_id);

CREATE TABLE oidc_login_states (
  state_hash text PRIMARY KEY, provider_id text NOT NULL REFERENCES oidc_providers(id),
  nonce text NOT NULL, pkce_verifier text NOT NULL, return_to text NULL,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX oidc_login_states_provider ON oidc_login_states (provider_id);

CREATE TABLE signing_keys (
  kid text PRIMARY KEY, alg text NOT NULL CHECK (alg IN ('RS256')),
  public_jwk jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT now(), retired_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now());

-- 2. Notes ----------------------------------------------------------------
CREATE TABLE notes (
  org_id uuid NOT NULL,
  commit_sha text NOT NULL CHECK (commit_sha ~ '^[0-9a-f]{40}([0-9a-f]{24})?$'),
  current_version int NOT NULL, content text NOT NULL, content_sha256 text NOT NULL,
  parse_status text NOT NULL CHECK (parse_status IN ('ok','failed','legacy')),
  schema_version text NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, commit_sha));

CREATE TABLE note_versions (
  org_id uuid NOT NULL, commit_sha text NOT NULL, version int NOT NULL,
  content text NOT NULL, content_sha256 text NOT NULL,
  uploaded_by_principal uuid NULL,
  principal_type text NOT NULL CHECK (principal_type IN ('user','service')),
  source text NOT NULL CHECK (source IN ('client','server_reconcile','migration')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, commit_sha, version),
  FOREIGN KEY (org_id, commit_sha) REFERENCES notes (org_id, commit_sha) ON DELETE CASCADE);

CREATE TABLE note_sessions (
  org_id uuid NOT NULL, commit_sha text NOT NULL, session_key text NOT NULL,
  agent text NULL, model text NULL, external_session_id text NULL,
  human_author text NULL, prompt_cas_hash text NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, commit_sha, session_key),
  FOREIGN KEY (org_id, commit_sha) REFERENCES notes (org_id, commit_sha) ON DELETE CASCADE);
CREATE INDEX note_sessions_external ON note_sessions (org_id, external_session_id);
CREATE INDEX note_sessions_key ON note_sessions (org_id, session_key);

CREATE TABLE note_ranges (
  org_id uuid NOT NULL, commit_sha text NOT NULL, file_path text NOT NULL, session_key text NOT NULL,
  start_line int NOT NULL CHECK (start_line >= 1), end_line int NOT NULL CHECK (end_line >= start_line),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, commit_sha, file_path, session_key, start_line),
  FOREIGN KEY (org_id, commit_sha) REFERENCES notes (org_id, commit_sha) ON DELETE CASCADE);

CREATE TABLE cas_objects (
  org_id uuid NOT NULL, hash text NOT NULL, size_bytes bigint NOT NULL, blob_key text NOT NULL,
  metadata jsonb NOT NULL DEFAULT '{}', uploaded_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, hash));

-- 3. Git host model -------------------------------------------------------
CREATE TABLE git_installations (
  id uuid PRIMARY KEY, org_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('github','gitlab','bitbucket','azure_devops')),
  external_id text NOT NULL, account_login text NOT NULL,
  suspended_at timestamptz NULL,   -- set by T22 on installation deleted/suspend
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (provider, external_id));   -- deployment-wide (09 section 10 G36 item 11, G39 item 5)

CREATE TABLE repos (
  id uuid PRIMARY KEY, org_id uuid NOT NULL,
  installation_id uuid NULL REFERENCES git_installations(id) ON DELETE SET NULL,
  provider text NOT NULL CHECK (provider IN ('github','gitlab','bitbucket','azure_devops')),
  external_id text NOT NULL, full_name text NOT NULL,
  url_normalized text NOT NULL, url_key text NOT NULL CHECK (url_key = lower(url_key)),
  default_branch text NOT NULL DEFAULT 'main', private boolean NOT NULL DEFAULT true,
  archived boolean NOT NULL DEFAULT false,
  active boolean NOT NULL DEFAULT true,   -- false when the App loses access or the repo is deleted (T22)
  mirror_path text NULL, last_fetched_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, url_normalized), UNIQUE (url_key), UNIQUE (provider, external_id));
CREATE INDEX repos_installation ON repos (installation_id);

CREATE TABLE repo_commits (
  org_id uuid NOT NULL, repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  commit_sha text NOT NULL,
  author_email text NULL, author_person_id uuid NULL REFERENCES people(id) ON DELETE SET NULL,
  committer_email text NULL, authored_at timestamptz NULL, committed_at timestamptz NULL,
  parent_count smallint NULL, subject text NULL, trailers jsonb NULL, combined_diff_lines int NULL,
  landed boolean NOT NULL DEFAULT false, landed_at timestamptz NULL,
  created_by_platform boolean NOT NULL DEFAULT false,
  tracking text NOT NULL DEFAULT 'pending' CHECK (tracking IN ('tracked','pending','untracked','bot','merge','automation')),
  tracking_source text NULL CHECK (tracking_source IN ('client','server')),
  bot_identity text NULL, pending_since timestamptz NULL,
  in_production_at timestamptz NULL, first_pushed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, repo_id, commit_sha));
CREATE INDEX repo_commits_sha ON repo_commits (org_id, commit_sha);
CREATE INDEX repo_commits_repo ON repo_commits (repo_id);
CREATE INDEX repo_commits_landed ON repo_commits (org_id, repo_id, landed_at) WHERE landed;
CREATE INDEX repo_commits_pending ON repo_commits (org_id, pending_since) WHERE tracking = 'pending';
CREATE INDEX repo_commits_author ON repo_commits (author_person_id);

CREATE TABLE pull_requests (
  id uuid PRIMARY KEY, org_id uuid NOT NULL,
  repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  number int NOT NULL, external_id text NOT NULL,
  author_person_id uuid NULL REFERENCES people(id) ON DELETE SET NULL, author_github_user_id bigint NULL,
  title text NOT NULL DEFAULT '', base_ref text NOT NULL, head_ref text NOT NULL,
  base_sha text NULL, head_sha text NULL,
  state text NOT NULL CHECK (state IN ('open','closed','merged')),
  merge_method text NULL CHECK (merge_method IN ('merge','squash','rebase')),
  merge_commit_sha text NULL, draft boolean NOT NULL DEFAULT false,
  additions int NULL, deletions int NULL, changed_files int NULL,
  labels text[] NOT NULL DEFAULT '{}', head_repo_full_name text NULL,
  first_commit_at timestamptz NULL, ready_for_review_at timestamptz NULL, first_review_at timestamptz NULL,
  approved_at timestamptz NULL, opened_at timestamptz NOT NULL, closed_at timestamptz NULL, merged_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (repo_id, number));
CREATE INDEX pull_requests_author ON pull_requests (author_person_id);
CREATE INDEX pull_requests_state ON pull_requests (org_id, state);

CREATE TABLE pr_commits (
  org_id uuid NOT NULL, pr_id uuid NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  commit_sha text NOT NULL, position int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (pr_id, commit_sha));
CREATE INDEX pr_commits_sha ON pr_commits (org_id, commit_sha);

CREATE TABLE pr_landed_commits (
  org_id uuid NOT NULL, pr_id uuid NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  commit_sha text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (pr_id, commit_sha));
CREATE INDEX pr_landed_commits_sha ON pr_landed_commits (org_id, commit_sha);

CREATE TABLE repo_aliases (
  org_id uuid NOT NULL, url_key text PRIMARY KEY CHECK (url_key = lower(url_key)),   -- deployment-wide (G36 item 11)
  repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('fork','redirect','manual')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX repo_aliases_repo ON repo_aliases (repo_id);

CREATE TABLE agent_identities (
  id uuid PRIMARY KEY, org_id uuid NULL,   -- NULL = deployment-wide (09 section 10 G34 item 3)
  match_kind text NOT NULL CHECK (match_kind IN ('author_email','committer_email','login','trailer')),
  pattern text NOT NULL, agent text NOT NULL,
  source text NOT NULL CHECK (source IN ('upstream','github','manual')),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, match_kind, pattern));

CREATE TABLE org_disabled_agent_identities (
  org_id uuid NOT NULL, agent_identity_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, agent_identity_id));

CREATE TABLE pushes (
  id uuid PRIMARY KEY, org_id uuid NOT NULL,
  repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  delivery_id text NOT NULL UNIQUE, ref text NOT NULL, before_sha text NOT NULL, after_sha text NOT NULL,
  forced boolean NOT NULL DEFAULT false, pusher_github_user_id bigint NULL,
  commit_count int NOT NULL DEFAULT 0, distinct_commit_count int NOT NULL DEFAULT 0, pushed_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX pushes_repo ON pushes (repo_id, pushed_at);

CREATE TABLE push_commits (
  org_id uuid NOT NULL, push_id uuid NOT NULL REFERENCES pushes(id) ON DELETE CASCADE, commit_sha text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (push_id, commit_sha));
CREATE INDEX push_commits_sha ON push_commits (org_id, commit_sha);

CREATE TABLE pr_events (
  id uuid PRIMARY KEY, org_id uuid NOT NULL,
  pr_id uuid NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  action text NOT NULL, actor_github_user_id bigint NULL,
  payload_subset jsonb NOT NULL DEFAULT '{}', occurred_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (pr_id, action, occurred_at));

CREATE TABLE pr_reviews (
  org_id uuid NOT NULL, github_review_id bigint PRIMARY KEY,
  pr_id uuid NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  reviewer_github_user_id bigint NULL,
  state text NOT NULL CHECK (state IN ('approved','changes_requested','commented','dismissed')),
  commit_id text NULL, body text NULL, submitted_at timestamptz NULL, dismissed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX pr_reviews_pr ON pr_reviews (pr_id);

CREATE TABLE pr_review_threads (
  org_id uuid NOT NULL, github_thread_id text PRIMARY KEY,
  pr_id uuid NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  path text NULL, line int NULL, side text NULL, resolved boolean NOT NULL DEFAULT false,
  resolved_by_github_user_id bigint NULL, resolved_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX pr_review_threads_pr ON pr_review_threads (pr_id);

CREATE TABLE pr_review_comments (
  org_id uuid NOT NULL, github_comment_id bigint PRIMARY KEY,
  pr_id uuid NOT NULL REFERENCES pull_requests(id) ON DELETE CASCADE,
  review_id bigint NULL, thread_id text NULL, author_github_user_id bigint NULL,
  path text NOT NULL, commit_id text NOT NULL, line int NULL, original_line int NULL, side text NULL,
  in_reply_to bigint NULL, body text NULL,
  github_created_at timestamptz NOT NULL, github_updated_at timestamptz NULL,
  target_origin_commit text NULL,
  target_kind text NULL CHECK (target_kind IN ('ai','human','untracked','unknown')),
  target_session_key text NULL, attributed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX pr_review_comments_pr ON pr_review_comments (pr_id);

CREATE TABLE check_runs (
  org_id uuid NOT NULL, github_check_run_id bigint PRIMARY KEY,
  repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  head_sha text NOT NULL, name text NOT NULL, app_slug text NULL, status text NULL, conclusion text NULL,
  started_at timestamptz NULL, completed_at timestamptz NULL,
  check_suite_id bigint NULL, workflow_run_id bigint NULL, run_attempt int NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX check_runs_repo_sha ON check_runs (repo_id, head_sha);

CREATE TABLE deployments (
  id uuid PRIMARY KEY, org_id uuid NOT NULL,
  repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('github_deployments','release_tag','branch','api')),
  external_id text NULL, sha text NOT NULL, ref text NULL, environment text NOT NULL,
  is_production boolean NOT NULL DEFAULT false, actor_github_user_id bigint NULL, status text NULL,
  created_at timestamptz NOT NULL DEFAULT now(),   -- event time (set by the writer)
  succeeded_at timestamptz NULL, updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, provider, external_id));
CREATE INDEX deployments_repo_sha ON deployments (repo_id, sha);

CREATE TABLE deployment_statuses (
  org_id uuid NOT NULL, github_status_id bigint PRIMARY KEY,
  deployment_id uuid NOT NULL REFERENCES deployments(id) ON DELETE CASCADE,
  state text NOT NULL, created_at timestamptz NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX deployment_statuses_deployment ON deployment_statuses (deployment_id);

CREATE TABLE repo_production_config (
  id uuid PRIMARY KEY, org_id uuid NOT NULL,
  repo_id uuid NULL REFERENCES repos(id) ON DELETE CASCADE,   -- NULL = org default
  provider text NOT NULL CHECK (provider IN ('github_deployments','release_tag','branch','api')),
  params jsonb NOT NULL DEFAULT '{}',
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, repo_id));
CREATE INDEX repo_production_config_repo ON repo_production_config (repo_id);

-- 4. Jobs, webhooks, admin -----------------------------------------------
CREATE TABLE jobs (
  id uuid PRIMARY KEY, org_id uuid NULL,   -- NULL = deployment-level job (09 section 10 G34 item 2, G36 item 5)
  kind text NOT NULL CHECK (kind IN ('repo_sync','github_backfill','push_record','landed_scan','attribution_fact',
    'note_arrived','pr_upsert','review_upsert','review_comment_upsert','comment_attribution','check_upsert',
    'deployment_upsert','production_mark','identity_sync','reconcile_sync','reconcile_merge','pr_snapshot','pr_final',
    'facts_sync','sweep','otel_quarantine_replay','otel_source_discovery','person_erasure','retention_enforce',
    'pr_attribution_render','seat_sync',
    'org_remap','platform_rollup','pending_release','pending_purge','join_request_expiry',
    'cost_allocation','budget_check')),
  dedupe_key text NULL, payload jsonb NOT NULL DEFAULT '{}',
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','parked','done','failed')),
  priority smallint NOT NULL DEFAULT 0, attempts int NOT NULL DEFAULT 0, max_attempts int NOT NULL DEFAULT 10,
  run_after timestamptz NOT NULL DEFAULT now(), waiting_on text NULL, deadline timestamptz NULL,
  deadline_passed boolean NOT NULL DEFAULT false, rerun_requested boolean NOT NULL DEFAULT false,
  locked_at timestamptz NULL, locked_by text NULL, last_error text NULL, finished_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX jobs_dedupe_active ON jobs (org_id, dedupe_key) NULLS NOT DISTINCT
  WHERE dedupe_key IS NOT NULL AND status IN ('queued','running','parked');
CREATE INDEX jobs_claim ON jobs (status, priority DESC, run_after);
CREATE INDEX jobs_waiting ON jobs (org_id, waiting_on) WHERE status = 'parked';
CREATE INDEX jobs_deadline ON jobs (deadline) WHERE status = 'parked';

CREATE TABLE webhook_deliveries (
  id uuid PRIMARY KEY, org_id uuid NOT NULL, provider text NOT NULL DEFAULT 'github',
  delivery_id text NOT NULL UNIQUE, event text NOT NULL, action text NULL,
  payload jsonb NOT NULL, received_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX webhook_deliveries_received ON webhook_deliveries (received_at);

CREATE TABLE audit_log (
  id uuid PRIMARY KEY, org_id uuid NULL,  -- NULL = platform action (09 section 10 G36 item 6)
  actor_person_id uuid NULL REFERENCES people(id) ON DELETE SET NULL,
  action text NOT NULL, target text NOT NULL, details jsonb NOT NULL DEFAULT '{}', at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX audit_log_at ON audit_log (org_id, at DESC);
CREATE INDEX audit_log_actor ON audit_log (actor_person_id);

CREATE TABLE client_installs (
  org_id uuid NOT NULL, install_id text NOT NULL,
  person_id uuid NULL REFERENCES people(id) ON DELETE SET NULL,
  git_ai_version text NULL, os text NULL, last_seen_at timestamptz NULL,
  last_metrics_at timestamptz NULL, last_notes_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, install_id));
CREATE INDEX client_installs_person ON client_installs (person_id);

CREATE TABLE otel_sources (
  service_name text PRIMARY KEY,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','onboarded')),
  allow_list jsonb NOT NULL DEFAULT '{}', person_attribute text NULL,
  cost_source text NULL CHECK (cost_source IN ('otel','gitai_token_usage')),
  first_seen_at timestamptz NOT NULL, onboarded_at timestamptz NULL, replayed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE settings (
  org_id uuid NOT NULL, key text NOT NULL, value jsonb NOT NULL,
  updated_by uuid NULL REFERENCES people(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, key));
CREATE INDEX settings_updated_by ON settings (updated_by);

CREATE TABLE job_schedules (
  id uuid PRIMARY KEY, org_id uuid NULL,  -- NULL = deployment-level job (09 section 10 G36 item 5)
  name text NOT NULL, interval_seconds int NOT NULL CHECK (interval_seconds > 0),
  next_run_at timestamptz NOT NULL, last_run_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, name));

CREATE TABLE facts_sync_watermarks (
  table_name text PRIMARY KEY, watermark timestamptz NOT NULL,   -- keyed by table only (09 section 10 G36 item 5)
  updated_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE raw_batches (
  id uuid PRIMARY KEY, org_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('metrics','notes','logs','otlp_metrics','otlp_logs','otlp_traces','cas','bundle')),
  blob_key text NOT NULL, size_bytes int NOT NULL, principal_id uuid NULL,
  received_at timestamptz NOT NULL, replayed_at timestamptz NULL,
  held_for_person_id uuid NULL, held_until timestamptz NULL,   -- 09 section 10 G35 item 8, G36 item 10
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX raw_batches_kind_time ON raw_batches (org_id, kind, received_at);

CREATE TABLE erasure_requests (
  id uuid PRIMARY KEY, org_id uuid NOT NULL,
  person_id uuid NOT NULL REFERENCES people(id),
  mode text NOT NULL CHECK (mode IN ('leaver','erasure')),
  scope text NOT NULL DEFAULT 'org' CHECK (scope IN ('org','all')),   -- 09 section 3.2, 10 G37 item 6
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','awaiting_platform','running','done','failed')),
  trigger text NOT NULL DEFAULT 'admin' CHECK (trigger IN ('admin','auto')),
  requested_by uuid NULL REFERENCES people(id),   -- NULL only for trigger = 'auto' (09 section 10 G31)
  created_at timestamptz NOT NULL DEFAULT now(), completed_at timestamptz NULL, report jsonb NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX erasure_requests_person ON erasure_requests (person_id);
CREATE INDEX erasure_requests_requested_by ON erasure_requests (requested_by);

CREATE TABLE seat_assignments (
  org_id uuid NOT NULL, product text NOT NULL,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('entra_group','manual')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, product, person_id));
CREATE INDEX seat_assignments_person ON seat_assignments (person_id);

-- 5. Views read by ClickHouse dictionaries --------------------------------
-- No security_invoker: they run with the owner's rights and bypass row-level security, so dictionaries see every org
-- (09 section 10 G23, G49).
CREATE VIEW ch_dict_person AS
  SELECT id, display_name, primary_email, active::int AS active FROM people;  -- no role: roles are per org (09 section 10 G34)
CREATE VIEW ch_dict_person_by_email AS
  SELECT email, person_id FROM person_emails WHERE person_id IS NOT NULL
  UNION SELECT lower(primary_email) AS email, id AS person_id FROM people;
CREATE VIEW ch_dict_person_teams AS
  SELECT org_id, person_id, array_agg(team_id ORDER BY team_id) AS team_ids FROM team_members GROUP BY org_id, person_id;  -- keyed (org_id, person_id), 09 section 10 G34 item 11
CREATE VIEW ch_dict_repo AS
  SELECT id, full_name, url_normalized, url_key, default_branch FROM repos;
CREATE VIEW ch_dict_repo_by_url AS
  SELECT url_key, id AS repo_id FROM repos UNION SELECT url_key, repo_id FROM repo_aliases;

-- Read-only role for ClickHouse dictionaries (09 section 10 G23). Roles are cluster-wide, so create it only if absent.
-- The login itself is created by `gitai-api migrate` (ensure_login), because its name and password are config.
DO $$ BEGIN
  CREATE ROLE gitai_dict_reader NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;   -- already there, or created by a parallel migration
END $$;
GRANT USAGE ON SCHEMA public TO gitai_dict_reader;
GRANT SELECT ON ch_dict_person, ch_dict_person_by_email, ch_dict_person_teams, ch_dict_repo, ch_dict_repo_by_url
  TO gitai_dict_reader;

-- 6. Row-level security on every table with org_id (09 section 10 G34 item 11, G36 item 6, G39 item 5) ----------------
-- `NULLIF(..., '')` because Postgres resets a custom setting to '' (not unset) after SET LOCAL ends (T03 hand-off).
-- Tables owned by the migrate login; the runtime login is not the owner, so the policies bind it.
DO $$
DECLARE t text; cond text;
BEGIN
  cond := 'org_id = NULLIF(current_setting(''app.org_id'', true), '''')::uuid OR current_setting(''app.org_scope'', true) = ''all''';
  FOR t IN SELECT c.table_name FROM information_schema.columns c
           JOIN information_schema.tables tb ON tb.table_name = c.table_name AND tb.table_schema = c.table_schema
           WHERE c.table_schema = current_schema() AND c.column_name = 'org_id' AND tb.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    IF t IN ('agent_identities', 'jobs', 'job_schedules', 'api_keys') THEN
      EXECUTE format('CREATE POLICY org_isolation ON %I USING (org_id IS NULL OR %s)', t, cond);
    ELSE
      EXECUTE format('CREATE POLICY org_isolation ON %I USING (%s)', t, cond);
    END IF;
  END LOOP;
END $$;

-- 7. updated_at trigger on every table that has the column -----------------
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT c.table_name FROM information_schema.columns c
           JOIN information_schema.tables tb ON tb.table_name = c.table_name AND tb.table_schema = c.table_schema
           WHERE c.table_schema = current_schema() AND c.column_name = 'updated_at' AND tb.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('CREATE OR REPLACE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
                   t || '_set_updated_at', t);
  END LOOP;
END $$;

-- 8. Runtime role for api and worker (09 section 10 G24): rows only, no DDL. Keep this block last so ALL TABLES covers every table above.
DO $$ BEGIN
  CREATE ROLE gitai_app_rw NOLOGIN;
EXCEPTION WHEN duplicate_object OR unique_violation THEN NULL;   -- already there, or created by a parallel migration
END $$;
GRANT USAGE ON SCHEMA public TO gitai_app_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gitai_app_rw;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gitai_app_rw;
REVOKE INSERT, UPDATE, DELETE ON _migrations FROM gitai_app_rw;
-- The owner-rights dictionary views bypass RLS, so the runtime login must not read them (09 section 10 G49).
REVOKE ALL ON ch_dict_person, ch_dict_person_by_email, ch_dict_person_teams, ch_dict_repo, ch_dict_repo_by_url
  FROM gitai_app_rw;
-- Later task migrations run as the same owner, so their new tables are granted automatically.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO gitai_app_rw;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO gitai_app_rw;

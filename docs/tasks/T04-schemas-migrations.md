# T04 — All Postgres and ClickHouse schemas, migration runner, org bootstrap

> Incorporates 09 §10 amendments: A1, A7, A8, C2, D1, D3, E1, F2, G23, G24, G31, G34, G35, G36, G39, G40, G49, G50, G53, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M0 |
| Wave | 2 |
| Size | L |
| Depends on | T03 |
| Blocks | T05, T08 |
| Implements | IDN-042 (partly: the seed), ORG-016 (partly: the columns), ORG-001 (partly: the default org and tables), ORG-007 (partly: the policies), PLT-015, PLT-017, NFR-002 (partly: AC1 and the `org_id` columns; writers fill them), PLT-016 (partly: `org_id NOT NULL` everywhere; writers set the value), PLT-018 (partly: ClickHouse column types), FCT-012, ING-010 (partly: ReplacingMergeTree sort keys with `event_hash`; T16 computes the hash), TRN-002 (partly: the `fact_session_events` sort key), FCT-009 (partly: engines and version columns of the copies; `synced_at` is T30), FCT-011 (partly: five of the seven dictionaries; `dict_team` and `dict_repo_production` are T35), PLT-007 (partly: `jobs.kind` accepts all 31 kinds; handlers are T05 and owners), ATT-001 (partly: `repo_commits.tracking` accepts every commit class including `automation`), FCT-003, NFR-025 (partly: the role, grants and login; the prod check is T03, the Azure secret T42), NFR-026 (partly: the runtime role, default privileges and login; the prod check is T03, the Job-only secret T42) |
| Branch | `task/T04-schemas-migrations` |

**Goal:** Create every Postgres and ClickHouse table up front, plus the migration runner behind `api migrate`, so feature tasks code against existing tables.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm -C server/packages/core exec vitest run --project integration test/migrate.int.test.ts` passes with `task stack:stores` running, and migrating twice changes nothing.

## Goal
Every table the system uses is created up front, in one initial migration per store (09 §3.1 "skeleton-first"). **In this edition the SQL already exists**: it was written, tested and reviewed in the Rust-era build and is seeded in `server/migrations/`. T04 therefore (1) **adopts and verifies the seeded SQL** against the schema listed below, (2) writes the **TypeScript migration runner** `@gitai/core` `migrate` that the api binary exposes as `api migrate`, and (3) proves both with integration tests. When this is done, `api migrate` on an empty Postgres and ClickHouse creates the full schema and the default org row, and running it again changes nothing. Feature tasks then code against these tables without creating their own.

## Seeded files (what exists, what you do with it)
| File | State | You |
|---|---|---|
| `server/migrations/postgres/0401_init.sql` | Seeded, complete (59 base tables, 5 `ch_dict_*` views, `set_updated_at()` and a `<table>_set_updated_at` trigger on every table, RLS with the G53 policy on every table with `org_id`, roles `gitai_dict_reader` and `gitai_app_rw` with grants and default privileges). Uses plain `CREATE TABLE` (not `IF NOT EXISTS`): the runner's version tracking is what makes it idempotent. | Treat as **merged**: never edit it, except the one-token fix in "Open question 1" if the owner confirms it. Verify it against "The Postgres schema" below and record every difference in the hand-off. |
| `server/migrations/clickhouse/0401_init.sql` | Seeded (27 tables, 5 dictionaries, roles `gitai_reader` and `gitai_quarantine_admin`), with `{{CH_DB}}`, `{{CH_QUARANTINE_DB}}`, `{{PG_HOST}}`, `{{PG_PORT}}`, `{{PG_DB}}`, `{{PG_USER}}`, `{{PG_PASSWORD}}` placeholders. | Treat as merged. Verify against "The ClickHouse schema". |
| `server/migrations/clickhouse/0402_otel.sql` | Seeded (7 exporter tables plus the trace-id helper table and view, in both `gitai` and `otel_quarantine`, 90-day TTL; generated from the exporter source at tag v0.120.0, source paths in its header comment). | Treat as merged. Verify; do not regenerate. |
| `server/packages/core/src/migrate.ts` | T03's placeholder. | Replace it. |
| `server/packages/api/src/main.ts` | T08's skeleton. | Add the `migrate` subcommand (registration line, see "Interfaces you provide" item 5). |

The "schema listings" in the two sections below are the **specification** the seeded SQL must satisfy; they are kept in the Rust-era DDL form on purpose. Where the seeded SQL and a listing differ, the listing paragraphs "Multiple orgs", "Onboarding", "G36", "G39" and the Rust-era deviations below explain why; anything else is a defect to record.

## Read first
- `SPECS.md` §24 (PLT-015 to PLT-018), §15 (FCT-009, FCT-011, FCT-012), §22 (NFR-002), §6 (ING-010), §7 (TRN-002), §11 (ATT-001 commit classes).
- `docs/09-build-contracts.md` §3 (all of it), §3.3 (numbering), §3.4 (who writes which ClickHouse table), §3.5 (org), §5.0, §5.1, §6.2 (job kinds), §7, §8, §9, §10 A8, C2, D1, D3, E1, F2, G23, G24, G49, G53, §10.0 (the G24 row), §10.8 TS3, TS4.
- `docs/04-data-model.md` §1 and §3 (all tables), plus `07-metrics.md` §1.1 (commit classes).
- `docs/02-decisions.md` D8, D9, D33, D34, D36–D53.
- `docs/handoffs/T04.md` and `T04F1.md` if present (Rust-era hand-offs; the summary of their language-neutral findings is folded in below).

## Context
- Postgres 16, ClickHouse 25.8 (09 §1). The Postgres runner is **in-house** (09 §10.0 G24 row): no migration library. ClickHouse has its own small runner. Both are in `server/packages/core/src/migrate.ts`.
- File names: `server/migrations/postgres/0401_init.sql`, `server/migrations/clickhouse/0401_init.sql` and `server/migrations/clickhouse/0402_otel.sql`. Later tasks add files like `2401_…sql` (09 §3.3). Never edit a merged migration.
- Rules for every Postgres table (09 §3.1): `org_id uuid NOT NULL` (except the deployment-level tables in 09 §10 G34 item 2), `updated_at timestamptz NOT NULL DEFAULT now()` maintained by the shared trigger `set_updated_at()`, enums as `text` with `CHECK (… IN (…))`, an index on every foreign-key column. `org_id` has **no** foreign key (so it needs no index of its own); org isolation comes from row-level security (09 §10 G34 item 11, G53: the policy uses `NULLIF(current_setting('app.org_id', true), '')::uuid`).
- Deviations from 04, decided in the Rust build because the build needs them (09 says "this file wins"; implemented in the seeded SQL; record them again in the hand-off):
  1. `repos.full_name` and `repos.url_key` added (GitHub clone URLs and case-insensitive matching need them).
  2. `pull_requests.base_sha`, `pull_requests.head_sha` added (reconciliation and snapshots need them).
  3. GitHub's own timestamps on `pr_review_comments` are `github_created_at` / `github_updated_at`, because `updated_at` is our trigger column. No other table needs this.
  4. `jobs` gains `deadline_passed`, `rerun_requested`, `locked_at`, `locked_by`, `finished_at` (needed by T05's queue semantics).
  5. `note_ranges` gets a primary key `(org_id, commit_sha, file_path, session_key, start_line)` so `facts_sync` can copy it.
  6. `webhook_deliveries` gains `org_id` and `action`.
  7. ClickHouse fact tables use dedupe-friendly `ORDER BY` keys (replayed uploads must not double count) and carry `event_hash`/`received_at`; details below.
  8. OTel tables: 09 §3.1 makes T04 create every table, and T18 runs the collector's ClickHouse exporter with `create_schema: false`, so `0402_otel.sql` creates the exporter's tables (`otel_logs`, `otel_traces`, `otel_metrics_sum`, `otel_metrics_gauge`, `otel_metrics_histogram`, `otel_metrics_exponential_histogram`, `otel_metrics_summary`) in **both** `gitai` and `otel_quarantine`, with a 90-day TTL (D23, D34). The four OTel fact tables (`fact_edit_decisions`, `fact_cc_cost`, `fact_active_time`, `fact_cc_api_errors`) are in `0401`. T18 owns the materialized views that fill the fact tables and verifies the OTel DDL against the exporter in its migration `1801`. In the seed, the metrics templates' `TTL` clause sits after `ORDER BY` (the exporter puts it before `PARTITION BY`); everything else is copied unchanged.
  9. `repo_commits.tracking` accepts `automation` (09 §10 D1; 07 §1.1) in addition to the 04 values.
  10. `jobs.kind` accepts the 31 kinds of 09 §6.2 plus §10 E1 (`pr_attribution_render`, `seat_sync`) and §10 G36 item 5 (`org_remap`, `platform_rollup`, `pending_release`, `pending_purge`, `join_request_expiry`). Counting with G40's `cost_allocation` and `budget_check`, the seeded CHECK holds **33** kinds (the "35" in G40 item 9 and in T05 is an arithmetic slip; no `client_drift` kind exists in any source).
  11. Every ClickHouse timestamp column is `DateTime64(3, 'UTC')` (09 §3.4, FCT-012), including client event times that arrive with second precision. The only exceptions are the exporter's own OTel tables (nanosecond `DateTime64(9)` as the exporter defines them) and `Date` columns.
  12. Other seed decisions to confirm in verification: `erasure_requests` has `scope` and status `awaiting_platform` (09 §3.2, G37 item 6); `orgs` has `entra_admin_group_id`, `entra_manager_group_id`, `team_group_prefix`; `dict_person` has no `role` attribute (the DDL listing below shows one; `ch_dict_person` has no role, G34, so with the column the dictionary would fail to load); `agent_identities` is `UNIQUE NULLS NOT DISTINCT (org_id, match_kind, pattern)`; `teams.source` defaults to `'entra'`; `facts_sync_watermarks` has no `org_id`; no `oauth_access_tokens` table exists (G34 item 2 names it, but 04 and 09 §3.2 do not); the small ReplacingMergeTree tables (`fact_pr`, `fact_pr_review`, `fact_pr_review_comment`, `fact_check_run`, `fact_push`, `fact_deployment`, `fact_pr_final` and the three copies) are deliberately unpartitioned, against FCT-012's wording, because a changing partition column would split a row's versions across partitions.
- **Three Postgres logins** (09 §10 G24): `MIGRATE_DATABASE_URL` is the schema owner and runs every migration; `DATABASE_URL` is the runtime login of api and worker (rows only, through role `gitai_app_rw`); `CLICKHOUSE_PG_USER` is the dictionary login (below). `run` connects only with `MIGRATE_DATABASE_URL` and throws `ConfigError` naming `MIGRATE_DATABASE_URL` if it is absent.
- **Dictionary login** (09 §10 G23): ClickHouse dictionaries read Postgres as `CLICKHOUSE_PG_USER`, a login that can select only the five `ch_dict_*` views. The migration creates the no-login role `gitai_dict_reader` and its grants; `run` creates or updates the login (its name and password come from config, so they can't go in a static migration file). The views keep the default `security_invoker = false`, so they run with their owner's rights and the role needs no grant on any base table; they are readable by `gitai_dict_reader` only, not by `gitai_app_rw` (09 §10 G49).
- `updated_at` is set from Postgres `now()` (transaction start time), not the app clock. `facts_sync` (T30) must therefore re-read a small overlap window; that's T30's concern, but say it in the hand-off.

**Multiple orgs (09 §10 G34, D63).** Apply 09 §10 G34 items 1–3 and 11 in `0401`: the deployment-level tables without `org_id`; `people` without `role` (and without `idp_subject`, see the G35 paragraph); `person_emails` keyed on `email`; `github_accounts` keyed on `github_user_id`; the new tables `org_entra_groups`, `org_memberships`, `team_managers`, `platform_role_grants`, `deployment_settings`, `org_disabled_agent_identities`; `orgs.slug UNIQUE`, `orgs.is_default` with a unique partial index on `is_default WHERE is_default`; nullable `org_id` on `jobs`, `job_schedules` and `agent_identities`; every unique constraint on an org-owned table includes `org_id` (e.g. `repos (org_id, url_normalized)`). Enable row-level security with the G34 policy (as corrected by G53) on every table that has `org_id`, owned by the migrate login so the runtime login `gitai_app` is subject to it. ClickHouse: team dictionaries keyed by `(org_id, team_id)`; `dict_person_by_email` stays keyed by email. `api migrate` upserts the default org (ORG-001, PLT-015). Tests: `rls_enabled_on_every_org_table` (query `pg_class.relrowsecurity` for every table with an `org_id` column), `default_org_seeded`, `deployment_tables_have_no_org_id`.

**Onboarding without directory sync (09 §10 G35, D64).** Add the G35 tables and columns: `orgs.directory_source`, `oidc_provider_id`, `email_code_enabled`, `email_code_for_admins`; `oidc_providers`, `person_identities`, `email_login_codes` (deployment-level); `org_email_domains`, `org_join_requests`; `teams.source`; `raw_batches.held_for_person_id uuid NULL`, `held_until timestamptz NULL` and `kind` values `otlp_metrics`, `otlp_logs`, `otlp_traces`, `cas`, `bundle` (09 §10 G36 item 10). `people` has no `idp_subject` (replaced by `person_identities`). `api migrate` upserts provider `entra-default` when `ENTRA_TENANT_ID` is set and sets the default org's `directory_source` accordingly (IDN-042, ORG-016).

**Consistency resolutions (09 §10 G36).** `oidc_providers.id text PRIMARY KEY` with `CHECK (id ~ '^[a-z0-9-]{3,40}$')`, `orgs.oidc_provider_id text NULL REFERENCES oidc_providers(id)`, `person_identities.provider text` (a provider id, `email` or `dev`); `oidc_login_states` is deployment-level (with `provider_id`, no `org_id`). `platform_role_grants.source` CHECK (`entra`, `manual`, `env`). `audit_log.org_id` is nullable (NULL = platform action). `jobs.org_id` and `job_schedules.org_id` are nullable; the dedupe index is `UNIQUE NULLS NOT DISTINCT (org_id, dedupe_key) WHERE status IN ('queued','running','parked')` and `job_schedules` is unique on `NULLS NOT DISTINCT (org_id, name)`. `git_installations UNIQUE (provider, external_id)`, `repos UNIQUE (provider, external_id)` and `repo_aliases PRIMARY KEY (url_key)` are deployment-wide (item 11). The DDL blocks below predate G34–G36; where they differ, these paragraphs win.

**Final consistency resolutions (09 §10 G39).** `api_keys.org_id` is nullable with `is_bootstrap bool NOT NULL DEFAULT false` and `CHECK (org_id IS NOT NULL OR (is_bootstrap AND principal_type = 'service'))`; its RLS policy is `org_id IS NULL OR <G34 policy>` (item 5). `repos.url_key` is unique deployment-wide (`UNIQUE (url_key)`), as are `repos (provider, external_id)` and `git_installations (provider, external_id)`; drop the `(org_id, …)` forms in the blocks below. Every view over org tables (`v_*`) is created `WITH (security_invoker = true)`, except the `ch_dict_*` dictionary views, which run with owner rights so the dictionary login needs no grant on any base table (09 §10 G23, G49). The same exception applies to T35's `ch_dict_team` and T38's `v_repo_production_status`. The default-org upsert (Interfaces item 1) writes `(id, name, slug, is_default, directory_source)`. These 12 tables are in `0401` (with the 47 in the DDL below that makes 59 base tables, plus the runner's `_migrations` = 60):
```sql
CREATE TABLE IF NOT EXISTS oidc_providers (id text PRIMARY KEY CHECK (id ~ '^[a-z0-9-]{3,40}$'), name text NOT NULL,
  issuer_url text NOT NULL, client_id text NOT NULL, client_secret_enc bytea NULL,
  scopes text NOT NULL DEFAULT 'openid email profile', email_claim text NOT NULL DEFAULT 'email',
  trust_email bool NOT NULL DEFAULT true, created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS person_identities (provider text NOT NULL, subject text NOT NULL,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE, created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (provider, subject));
CREATE TABLE IF NOT EXISTS email_login_codes (id uuid PRIMARY KEY, email text NOT NULL, code_hash text NOT NULL,
  expires_at timestamptz NOT NULL, attempts int NOT NULL DEFAULT 0, used_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS oidc_login_states (state_hash text PRIMARY KEY, provider_id text NOT NULL REFERENCES oidc_providers(id),
  nonce text NOT NULL, pkce_verifier text NOT NULL, return_to text NULL, created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS platform_role_grants (id uuid PRIMARY KEY, person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('superuser','operator','analyst')), org_ids uuid[] NULL,
  source text NOT NULL CHECK (source IN ('entra','manual','env')), granted_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS deployment_settings (key text PRIMARY KEY, value jsonb NOT NULL,
  locked bool NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now());
-- org-owned (RLS with the G34 policy):
CREATE TABLE IF NOT EXISTS org_entra_groups (org_id uuid NOT NULL REFERENCES orgs(id), group_id text NOT NULL,
  priority int NOT NULL DEFAULT 100, updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, group_id));
CREATE TABLE IF NOT EXISTS org_memberships (org_id uuid NOT NULL REFERENCES orgs(id), person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('member','manager','admin')), role_source text NOT NULL CHECK (role_source IN ('entra','manual')),
  is_home bool NOT NULL DEFAULT false, home_source text NOT NULL DEFAULT 'entra' CHECK (home_source IN ('entra','manual')),
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, person_id));
CREATE UNIQUE INDEX IF NOT EXISTS org_memberships_one_home ON org_memberships (person_id) WHERE is_home;
CREATE TABLE IF NOT EXISTS team_managers (org_id uuid NOT NULL, team_id uuid NOT NULL REFERENCES teams(id) ON DELETE CASCADE,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE, source text NOT NULL CHECK (source IN ('entra','manual')),
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (team_id, person_id));
CREATE TABLE IF NOT EXISTS org_disabled_agent_identities (org_id uuid NOT NULL, agent_identity_id uuid NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, agent_identity_id));
CREATE TABLE IF NOT EXISTS org_email_domains (domain text PRIMARY KEY CHECK (domain = lower(domain)), org_id uuid NOT NULL REFERENCES orgs(id),
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS org_join_requests (id uuid PRIMARY KEY, org_id uuid NOT NULL REFERENCES orgs(id),
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  status text NOT NULL CHECK (status IN ('pending','approved','rejected','expired')), requested_at timestamptz NOT NULL,
  decided_by uuid NULL, decided_at timestamptz NULL, reason text NULL, updated_at timestamptz NOT NULL DEFAULT now());
```
Indexes on every foreign-key column as for the other tables.

**Cost accounting, budgets and export (09 §10 G40, D67).** `cost_allocation` and `budget_check` are in the `jobs.kind` CHECK. The `budgets` and `budget_alerts` tables and the two ClickHouse facts are created by T50's migrations, not here.

## You own
- `server/migrations/postgres/0401_init.sql`, `server/migrations/clickhouse/0401_init.sql`, `server/migrations/clickhouse/0402_otel.sql` (seeded; you verify them and, if the owner confirms Open question 1, apply its one-token fix)
- `server/packages/core/src/migrate.ts` (replace T03's placeholder; keep `run(config: Config): Promise<void>`)
- `server/packages/core/test/migrate.int.test.ts` and, for the statement splitter and placeholder renderer, `server/packages/core/src/migrate.test.ts`
- `server/packages/core/scripts/db-types.ts` (T03's file): change only its apply step to call `migrate.runPostgres`, and regenerate `src/db/schema.generated.ts`; the diff must be empty (09 §10 TS3)
- Dependencies: `commander` is in 09 §1 and goes into `server/packages/api/package.json` if T08 has not added it. `core` needs no new dependency (`pg`, `kysely`, `@clickhouse/client`, `zod`, `pino` are T03's). Do not add a migration library.

## Interfaces you provide
1. `migrate.run(config): Promise<void>`: connects with `MIGRATE_DATABASE_URL`, applies Postgres migrations, ensures the runtime and dictionary logins, applies ClickHouse migrations, then upserts the default org (`id = ORG_ID`, `name = ORG_NAME`, `slug` from the name, `is_default = true`, `directory_source` = `entra` when `ENTRA_TENANT_ID` is set, else `manual`) and, when `ENTRA_TENANT_ID` is set, the `entra-default` OIDC provider assigned to it. Idempotent; other orgs are untouched.
2. `migrate.ensureLogin(db: Db, user: string, password: string, member_of: "gitai_app_rw" | "gitai_dict_reader"): Promise<void>` (exported for tests).
3. `migrate.runPostgres(db: Db): Promise<{ applied: string[] }>` and `migrate.runClickhouse(config: Config, vars: ChVars): Promise<{ applied: string[] }>` (exported so tests and T15/T43 tooling can call them).
4. `interface ChVars { ch_db: string; ch_quarantine_db: string; pg_host: string; pg_port: number; pg_user: string; pg_password: string; pg_db: string }` and `chVarsFromConfig(config): ChVars`; `pg_user` and `pg_password` are `config.clickhouse_pg_user` and `config.clickhouse_pg_password.reveal()` (09 §10 G23), never the `DATABASE_URL` credentials; `pg_host` is `config.clickhouse_pg_host` (`CLICKHOUSE_PG_HOST`, 09 §10 F2) when set, otherwise derived from `DATABASE_URL` as in Steps 4.4. Also exported for tests: `renderClickhouse(files, vars)` returning the rendered, split statements per file.
5. The `migrate` subcommand of `server/packages/api/src/main.ts`, built with `commander`: `node server/packages/api/dist/main.js migrate` (dev: `pnpm --filter @gitai/api exec tsx src/main.ts migrate`) loads the config with `loadConfig`, calls `migrate.run`, prints a `ConfigError` and exits non-zero on bad config (PLT-013), exits 1 on any other failure and 0 on success. It is one registration line plus the subcommand body in T08's `main.ts`; T08 owns the rest of the file. `task migrate` wraps it (T01's target). The compose `migrate` service (T02, seeded, currently `gitai-api migrate`) runs the same command; T02 adapts that line.
6. The schema in "The Postgres schema" and "The ClickHouse schema" below, exactly (as the seeded SQL).

## Interfaces you consume
- `@gitai/core` `Config`, `loadConfig`, `Secret`, `AppError`, `Db`, `createLogger` from T03. Use the T03 logger; log each applied migration at info level with `org_id: "platform"` (deployment-level work, G34 item 15).
- `ORG_ID`, `ORG_NAME`, `DATABASE_URL`, `MIGRATE_DATABASE_URL`, `CLICKHOUSE_*`, `ENTRA_TENANT_ID`, `ENTRA_AUTHORITY_URL` from config.
- The seeded SQL files, read from disk at runtime (see Steps 4.1 on locating them in `dist/`).

## Steps
1. Write `server/packages/core/test/migrate.int.test.ts` and the unit tests with the tests in "Tests to write" first; they fail until the runner exists.
2. **Verify the seeded SQL.** Apply `0401_init.sql` (Postgres) on a clean scratch database with `psql -v ON_ERROR_STOP=1` after creating `public._migrations` (see 4.3), and the two ClickHouse files with rendered placeholders; then check them against "The Postgres schema", "The ClickHouse schema", the G34 to G40 paragraphs and the Rust-era deviations above: table list (59), columns and constraints of every listed table, RLS on every `org_id` table, views, grants, dictionaries, 27 ClickHouse tables, 7 exporter tables twice. Record every difference in the hand-off (Deviations). Do not edit the seeded files except as Open question 1 says. The tests in "Tests to write" are the mechanical part of this verification.
3. Write `migrate.ts` (below). The tests must pass without changing the seeded SQL (except Open question 1).
4. In `migrate.ts`:
   1. **Locating files.** `MIGRATIONS_DIR` = env `MIGRATIONS_DIR` if set, else `server/migrations` resolved from the package (`new URL("../../../migrations/", import.meta.url)` from `src/` or `dist/`, which are the same depth). The Docker image (T02) copies `server/migrations/` next to the app and sets `MIGRATIONS_DIR`. Read `postgres/` and `clickhouse/` with `node:fs/promises`; accept only names matching `^\d{4}_[a-z0-9_]+\.sql$`, sort by the numeric prefix, fail on a duplicate prefix.
   2. **Splitting.** `splitStatements(sql)` for ClickHouse: a statement ends at a line whose trimmed text, after cutting a `--` comment that lies outside single quotes (a `'` that follows a backslash is an escaped quote and does not toggle the state), ends with `;`; skip lines that are only a comment; drop the trailing `;`; throw if the last statement has no `;`. (The Rust build had two defects here: a `;` inside an inline `-- comment;`, and a rendered value such as `a'b--c` confusing the quote scan. Both are covered by unit tests below.) Postgres files are sent whole, not split.
   3. **`runPostgres(db)`**: first `CREATE TABLE IF NOT EXISTS public._migrations (version int PRIMARY KEY, name text NOT NULL, checksum text NOT NULL, applied_at timestamptz NOT NULL DEFAULT now())` (this is the 09 §10 G24 row, `public`-qualified; the seeded `0401` refers to it, see Open question 1), then take `pg_advisory_lock` on a fixed key, read the applied rows, and for each file in order: if applied, compare `sha256` hex of the file bytes with the stored `checksum` and **throw `AppError.internal` naming the file if it differs** (a merged migration was edited); if not applied, run the whole file and insert its `_migrations` row **in one transaction** (the `DO $$ … $$` blocks in `0401` run after every `CREATE TABLE`), then log it. Release the lock in `finally`. The advisory lock lets migrations of different databases on one cluster and concurrent callers run safely.
   4. **`chVarsFromConfig`**: parse `DATABASE_URL` with `new URL` for host, port (default 5432) and database (percent-decode with `decodeURIComponent`); take user and password from `CLICKHOUSE_PG_USER` and `CLICKHOUSE_PG_PASSWORD`. **Host seen from ClickHouse:** if `config.clickhouse_pg_host` (`CLICKHOUSE_PG_HOST`) is set, use it. Otherwise, if the host is `localhost` or `127.0.0.1`, use `postgres` (the compose service name), because ClickHouse runs in its own container; else use the host as is. `ch_db` = `config.clickhouse_db`; `ch_quarantine_db` = `"otel_quarantine"`.
   5. **`runClickhouse(config, vars)`**: create a `@clickhouse/client` client **without** a database; `CREATE DATABASE IF NOT EXISTS {ch_db}`; `CREATE TABLE IF NOT EXISTS {ch_db}._migrations (version UInt32, name String, applied_at DateTime64(3,'UTC')) ENGINE = MergeTree ORDER BY version` (09 §3.3); read applied versions; for each file sorted by its 4-digit numeric prefix and not applied: replace every `{{NAME}}` placeholder (an unknown placeholder is an error, a value is inserted verbatim after single-quote and backslash escaping for ClickHouse string literals), split into statements, run each in order with `client.command({ query })` (pass no `query_params`, so ClickHouse does not interpret `{name:Type}` or `?`), then insert the version row with `client.insert`. Do not set a session database. Never log a rendered statement (it contains the dictionary password).
   6. **`ensureLogin(db, user, password, member_of)`**, called twice: for the `DATABASE_URL` user and password with `gitai_app_rw`, and for `CLICKHOUSE_PG_USER`/`CLICKHOUSE_PG_PASSWORD` with `gitai_dict_reader`. Take `pg_advisory_lock` for the call. If no role named `user` exists, build `CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEROLE NOCREATEDB` **server-side** with `SELECT format($1, $2, $3)` (so Postgres quotes the name and password; never string-concatenate them in TypeScript) and execute the result; else build and execute `ALTER ROLE %I WITH LOGIN PASSWORD %L` the same way (re-running migrate rotates the password; an existing login's flags are not changed). Then `GRANT <member_of> TO %I` (idempotent; `member_of` is checked against the two allowed names). Throw `AppError.internal` if `user` equals `current_user` (the migration user): altering the owner's password would lock out migrate. Never log the password.
   7. **`run(config)`**: require `MIGRATE_DATABASE_URL`, open a `pg` pool and Kysely `Db` with it, `runPostgres`, `ensureLogin` (runtime, then dictionary), `runClickhouse`, then `INSERT INTO orgs (id, name, slug, is_default, directory_source) VALUES (...) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name` (09 §10 G34 item 1, G35 item 1, G39 item 5; the slug collapses every run of non-alphanumeric characters to one `-` and trims dashes: `Acme (test)` becomes `acme-test`; the upsert updates `name` only so the slug stays stable), and the `entra-default` provider when `ENTRA_TENANT_ID` is set (`issuer_url = ENTRA_AUTHORITY_URL (the whole issuer URL, as in `.env.test`) or, when unset, `https://login.microsoftonline.com/{tenant}/v2.0``; assigned to the default org only if it has no provider yet). Close the pool.
5. Add the `migrate` subcommand to `api/src/main.ts` (Interfaces item 5).
6. Make the tests pass. Integration tests create a fresh Postgres database `gitai_t_<8 random hex>` (`CREATE DATABASE` on a `MIGRATE_DATABASE_URL` connection) and ClickHouse databases `gitai_t_<hex>` / `otelq_t_<hex>` via a custom `ChVars`, and drop them at the end. Tests that call `migrate.run` write the quarantine tables to the fixed `otel_quarantine` database (idempotent, never dropped) and are serialised by a lock; mention this to the integrator.
7. Change `scripts/db-types.ts` to call `migrate.runPostgres` instead of applying the SQL itself, run `task db:types`, and check `git diff --exit-code server/packages/core/src/db/schema.generated.ts` is empty (the generator excludes `public._migrations`).

## The Postgres schema (`0401_init.sql`)
Write this file verbatim (you may reorder for foreign keys, add comments, and fix syntax errors; do not change names, types or constraints without reporting it), **except** where the G34, G35 and G36 paragraphs above differ: they win. In particular, drop `org_id` from the deployment-level tables (`people`, `person_emails`, `github_accounts`, `web_sessions`, `oauth_*`, `install_nonces`, `oauth_link_states`, `oidc_login_states`, `signing_keys`, `otel_sources`), drop `people.role` and `people.idp_subject`, and add the new G34–G36 tables.

```sql
CREATE OR REPLACE FUNCTION set_updated_at() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN NEW.updated_at = now(); RETURN NEW; END $$;

-- 1. Identity -------------------------------------------------------------
CREATE TABLE orgs (
  id uuid PRIMARY KEY, name text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());

CREATE TABLE people (
  id uuid PRIMARY KEY, org_id uuid NOT NULL,
  display_name text NOT NULL, primary_email text NOT NULL, idp_subject text UNIQUE,
  role text NOT NULL DEFAULT 'member' CHECK (role IN ('member','manager','admin')),
  active boolean NOT NULL DEFAULT true,
  deactivated_at timestamptz NULL,   -- set by T10 when active becomes false (09 §10 G31)
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE UNIQUE INDEX people_org_email ON people (org_id, lower(primary_email));

CREATE TABLE person_emails (
  org_id uuid NOT NULL, email text NOT NULL CHECK (email = lower(email)),
  person_id uuid NULL REFERENCES people(id) ON DELETE SET NULL,
  source text NOT NULL CHECK (source IN ('git','idp','otel','manual')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, email));
CREATE INDEX person_emails_person ON person_emails (person_id);

CREATE TABLE teams (
  id uuid PRIMARY KEY, org_id uuid NOT NULL, name text NOT NULL, idp_group_id text NULL,
  parent_team_id uuid NULL REFERENCES teams(id) ON DELETE SET NULL,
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

CREATE TABLE api_keys (
  id uuid PRIMARY KEY, org_id uuid NOT NULL, name text NOT NULL,
  key_hash text NOT NULL UNIQUE, key_prefix text NOT NULL,
  principal_type text NOT NULL CHECK (principal_type IN ('service','ci','personal')),
  person_id uuid NULL REFERENCES people(id) ON DELETE CASCADE,
  scopes text[] NOT NULL DEFAULT '{}',
  created_by uuid NULL REFERENCES people(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NULL,
  last_used_at timestamptz NULL, revoked_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((principal_type = 'personal') = (person_id IS NOT NULL)));
CREATE INDEX api_keys_person ON api_keys (person_id);
CREATE INDEX api_keys_created_by ON api_keys (created_by);

CREATE TABLE oauth_device_codes (
  device_code_hash text PRIMARY KEY, user_code text NOT NULL UNIQUE, org_id uuid NOT NULL,
  person_id uuid NULL REFERENCES people(id) ON DELETE CASCADE,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','denied','expired')),
  expires_at timestamptz NOT NULL, interval_s int NOT NULL DEFAULT 5,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX oauth_device_codes_person ON oauth_device_codes (person_id);

CREATE TABLE oauth_tokens (
  id uuid PRIMARY KEY, org_id uuid NOT NULL,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  access_hash text NOT NULL UNIQUE, refresh_hash text NOT NULL UNIQUE,
  access_expires_at timestamptz NOT NULL, refresh_expires_at timestamptz NOT NULL,
  client_info jsonb NOT NULL DEFAULT '{}', revoked_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX oauth_tokens_person ON oauth_tokens (person_id);

CREATE TABLE install_nonces (
  nonce_hash text PRIMARY KEY, org_id uuid NOT NULL,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL, used_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX install_nonces_person ON install_nonces (person_id);

CREATE TABLE github_accounts (
  org_id uuid NOT NULL, github_user_id bigint NOT NULL, login text NOT NULL,
  person_id uuid NULL REFERENCES people(id) ON DELETE SET NULL,
  link_source text NULL CHECK (link_source IN ('saml','commit_email','user_oauth','manual')),
  linked_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, github_user_id));
CREATE INDEX github_accounts_person ON github_accounts (person_id);
CREATE INDEX github_accounts_login ON github_accounts (org_id, lower(login));

CREATE TABLE web_sessions (
  id_hash text PRIMARY KEY, org_id uuid NOT NULL,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  revoked_at timestamptz NULL, user_agent text NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX web_sessions_person ON web_sessions (person_id);

CREATE TABLE oauth_link_states (
  state_hash text PRIMARY KEY, org_id uuid NOT NULL,
  person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('github')),
  created_at timestamptz NOT NULL DEFAULT now(), expires_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX oauth_link_states_person ON oauth_link_states (person_id);

CREATE TABLE signing_keys (
  kid text PRIMARY KEY, org_id uuid NOT NULL, alg text NOT NULL CHECK (alg IN ('RS256')),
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
  UNIQUE (org_id, provider, external_id));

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
  UNIQUE (org_id, url_normalized), UNIQUE (org_id, url_key), UNIQUE (org_id, provider, external_id));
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
  org_id uuid NOT NULL, url_key text NOT NULL CHECK (url_key = lower(url_key)),
  repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  source text NOT NULL CHECK (source IN ('fork','redirect','manual')),
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, url_key));
CREATE INDEX repo_aliases_repo ON repo_aliases (repo_id);

CREATE TABLE agent_identities (
  id uuid PRIMARY KEY, org_id uuid NOT NULL,
  match_kind text NOT NULL CHECK (match_kind IN ('author_email','committer_email','login','trailer')),
  pattern text NOT NULL, agent text NOT NULL,
  source text NOT NULL CHECK (source IN ('upstream','github','manual')),
  enabled boolean NOT NULL DEFAULT true,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (org_id, match_kind, pattern));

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
  id uuid PRIMARY KEY, org_id uuid NULL,   -- NULL = deployment-level job (09 §10 G34 item 2, G36 item 5)
  kind text NOT NULL CHECK (kind IN ('repo_sync','github_backfill','push_record','landed_scan','attribution_fact',
    'note_arrived','pr_upsert','review_upsert','review_comment_upsert','comment_attribution','check_upsert',
    'deployment_upsert','production_mark','identity_sync','reconcile_sync','reconcile_merge','pr_snapshot','pr_final',
    'facts_sync','sweep','otel_quarantine_replay','otel_source_discovery','person_erasure','retention_enforce',
    'pr_attribution_render','seat_sync',
    'org_remap','platform_rollup','pending_release','pending_purge','join_request_expiry')),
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
  id uuid PRIMARY KEY, org_id uuid NULL,  -- NULL = platform action (09 §10 G36 item 6)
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
  org_id uuid NOT NULL, service_name text NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','onboarded')),
  allow_list jsonb NOT NULL DEFAULT '{}', person_attribute text NULL,
  cost_source text NULL CHECK (cost_source IN ('otel','gitai_token_usage')),
  first_seen_at timestamptz NOT NULL, onboarded_at timestamptz NULL, replayed_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, service_name));

CREATE TABLE settings (
  org_id uuid NOT NULL, key text NOT NULL, value jsonb NOT NULL,
  updated_by uuid NULL REFERENCES people(id) ON DELETE SET NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, key));
CREATE INDEX settings_updated_by ON settings (updated_by);

CREATE TABLE job_schedules (
  id uuid PRIMARY KEY, org_id uuid NULL,  -- NULL = deployment-level job (09 §10 G36 item 5)
  name text NOT NULL, interval_seconds int NOT NULL CHECK (interval_seconds > 0),
  next_run_at timestamptz NOT NULL, last_run_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE NULLS NOT DISTINCT (org_id, name));

CREATE TABLE facts_sync_watermarks (
  org_id uuid NOT NULL, table_name text NOT NULL, watermark timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, table_name));

CREATE TABLE raw_batches (
  id uuid PRIMARY KEY, org_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('metrics','notes','logs','otlp_metrics','otlp_logs','otlp_traces','cas','bundle')),
  blob_key text NOT NULL, size_bytes int NOT NULL, principal_id uuid NULL,
  received_at timestamptz NOT NULL, replayed_at timestamptz NULL,
  held_for_person_id uuid NULL, held_until timestamptz NULL,   -- 09 §10 G35 item 8, G36 item 10
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX raw_batches_kind_time ON raw_batches (org_id, kind, received_at);

CREATE TABLE erasure_requests (
  id uuid PRIMARY KEY, org_id uuid NOT NULL,
  person_id uuid NOT NULL REFERENCES people(id),
  mode text NOT NULL CHECK (mode IN ('leaver','erasure')),
  status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued','running','done','failed')),
  trigger text NOT NULL DEFAULT 'admin' CHECK (trigger IN ('admin','auto')),
  requested_by uuid NULL REFERENCES people(id),   -- NULL only for trigger = 'auto' (09 §10 G31)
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
-- No security_invoker: they run with the owner's rights, bypassing RLS, so dictionaries see every org (09 §10 G49).
CREATE VIEW ch_dict_person AS
  SELECT id, display_name, primary_email, active::int AS active FROM people;  -- no role: roles are per org (09 §10 G34)
CREATE VIEW ch_dict_person_by_email AS
  SELECT email, person_id FROM person_emails WHERE person_id IS NOT NULL
  UNION SELECT lower(primary_email) AS email, id AS person_id FROM people;
CREATE VIEW ch_dict_person_teams AS
  SELECT org_id, person_id, array_agg(team_id ORDER BY team_id) AS team_ids FROM team_members GROUP BY org_id, person_id;  -- keyed (org_id, person_id), 09 §10 G34 item 11
CREATE VIEW ch_dict_repo AS
  SELECT id, full_name, url_normalized, url_key, default_branch FROM repos;
CREATE VIEW ch_dict_repo_by_url AS
  SELECT url_key, id AS repo_id FROM repos UNION SELECT url_key, repo_id FROM repo_aliases;

-- Read-only role for ClickHouse dictionaries (09 §10 G23). Roles are cluster-wide, so create it only if absent.
-- The login itself is created by `gitai-api migrate` (ensure_login), because its name and password are config.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gitai_dict_reader') THEN
    CREATE ROLE gitai_dict_reader NOLOGIN;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO gitai_dict_reader;
GRANT SELECT ON ch_dict_person, ch_dict_person_by_email, ch_dict_person_teams, ch_dict_repo, ch_dict_repo_by_url
  TO gitai_dict_reader;

-- Runtime role for api and worker (09 §10 G24): rows only, no DDL. Keep this block last so ALL TABLES covers every table above.
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'gitai_app_rw') THEN
    CREATE ROLE gitai_app_rw NOLOGIN;
  END IF;
END $$;
GRANT USAGE ON SCHEMA public TO gitai_app_rw;
GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA public TO gitai_app_rw;
GRANT USAGE, SELECT ON ALL SEQUENCES IN SCHEMA public TO gitai_app_rw;
REVOKE INSERT, UPDATE, DELETE ON _migrations FROM gitai_app_rw;
-- The owner-rights dictionary views bypass RLS, so the runtime login must not read them (09 §10 G49).
REVOKE ALL ON ch_dict_person, ch_dict_person_by_email, ch_dict_person_teams, ch_dict_repo, ch_dict_repo_by_url
  FROM gitai_app_rw;
-- Later task migrations run as the same owner, so their new tables are granted automatically.
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT SELECT, INSERT, UPDATE, DELETE ON TABLES TO gitai_app_rw;
ALTER DEFAULT PRIVILEGES IN SCHEMA public GRANT USAGE, SELECT ON SEQUENCES TO gitai_app_rw;

-- 6. updated_at trigger on every table that has the column -----------------
DO $$
DECLARE t text;
BEGIN
  FOR t IN SELECT c.table_name FROM information_schema.columns c
           JOIN information_schema.tables tb ON tb.table_name = c.table_name AND tb.table_schema = c.table_schema
           WHERE c.table_schema = current_schema() AND c.column_name = 'updated_at' AND tb.table_type = 'BASE TABLE'
  LOOP
    EXECUTE format('CREATE TRIGGER %I BEFORE UPDATE ON %I FOR EACH ROW EXECUTE FUNCTION set_updated_at()',
                   t || '_set_updated_at', t);
  END LOOP;
END $$;
```

## The ClickHouse schema (`0401_init.sql`)
Placeholders `{{CH_DB}}`, `{{CH_QUARANTINE_DB}}`, `{{PG_HOST}}`, `{{PG_PORT}}`, `{{PG_USER}}`, `{{PG_PASSWORD}}`, `{{PG_DB}}` are replaced by the runner (see Steps). Every statement uses `IF NOT EXISTS` so a half-applied file can be re-run. Statements end with `;` at the end of a line.

```sql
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
CREATE DICTIONARY IF NOT EXISTS {{CH_DB}}.dict_person (
  id UUID, display_name String, primary_email String, role String, active UInt8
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
```
Look-ups use tuples for complex keys, e.g. `dictGetOrNull('gitai.dict_person_by_email', 'person_id', tuple(lower(email)))`.

### The OTel exporter tables (`0402_otel.sql`)
Write `server/migrations/clickhouse/0402_otel.sql` with the `CREATE TABLE IF NOT EXISTS` statements that the OpenTelemetry Collector contrib ClickHouse exporter at tag **v0.120.0** issues when `create_schema: true`, for each of `otel_logs`, `otel_traces` (and the trace-id helper table and view the exporter creates with it, if any), `otel_metrics_sum`, `otel_metrics_gauge`, `otel_metrics_histogram`, `otel_metrics_exponential_histogram`, `otel_metrics_summary`:
1. Open `https://github.com/open-telemetry/opentelemetry-collector-contrib/tree/v0.120.0/exporter/clickhouseexporter` and search that directory for `CREATE TABLE IF NOT EXISTS`. Copy each statement exactly (column names, types, codecs, indexes, `ORDER BY`, `PARTITION BY`, `SETTINGS`).
2. Fill the exporter's format placeholders: database `{{CH_DB}}`, table names as listed, cluster clause empty, engine `MergeTree()`, TTL `TTL toDateTime(<the template's timestamp column>) + toIntervalDay(90)`.
3. Repeat every statement for `{{CH_QUARANTINE_DB}}` (same tables, same TTL; D34).
4. Record the source file paths and line ranges at the top of `0402_otel.sql` as comments and in hand-off notes.
Keep the column names T18 relies on (from the exporter): `ServiceName`, `ResourceAttributes Map(LowCardinality(String), String)`, `Attributes`/`LogAttributes`, `MetricName`, `TimeUnix DateTime64(9)`, `Timestamp DateTime64(9)`, `Value Float64`, `AggregationTemporality Int32`, `Body String`. If the exporter source differs from these, the exporter source wins; report the difference.

### Dictionary fallback
If ClickHouse 25.8 rejects `Array(UUID)` as a dictionary attribute, change `dict_team_members.team_ids` to `String` holding comma-separated UUIDs (and the view to `string_agg(team_id::text, ',')`) and report it.

## Rules and edge cases
- Each Postgres migration file runs, together with its `_migrations` row, in a single transaction. The `DO $$ … $$` block must run after every `CREATE TABLE`.
- `UNIQUE NULLS NOT DISTINCT` needs Postgres ≥ 15 (we use 16).
- ClickHouse statements must not depend on the `default` database: always fully qualify with `{{CH_DB}}`.
- Never put real credentials in migration files; only placeholders. The dictionary placeholders `{{PG_USER}}`/`{{PG_PASSWORD}}` carry the read-only login, never the `DATABASE_URL` credentials. The runner never logs a rendered ClickHouse statement or a password.
- If an embedded ClickHouse file fails half way, the next run re-executes it from the start; every statement is `IF NOT EXISTS`, so that's safe. `GRANT` is idempotent.
- The Postgres runner refuses to continue when the checksum of an applied file differs from the recorded one (a merged migration was edited).
- Do not create materialized views over the OTel tables (T18) or any Cube view or dictionary owned by T35 (`dict_team`, `dict_repo_production`, `public_v1_*`).
- SQL for the default org and logins uses bound parameters or server-side `format(%I, %L)`; no string-built SQL in TypeScript (AGENTS §7).

## Tests to write
Integration (`pnpm -C server/packages/core exec vitest run --project integration test/migrate.int.test.ts`, stores running; each test migrates its own databases) and unit (`src/migrate.test.ts`):

| Test | Steps | Expected |
|---|---|---|
| `migrate_fresh_creates_everything` | run on fresh DBs | Postgres `information_schema.tables` contains all 59 base tables listed in this file (the 47 in the DDL below plus the 12 in the G39 paragraph; plus the runner's `_migrations`) and the 5 `ch_dict_*` views; ClickHouse `system.tables` for `ch_db` contains, by name, the 27 tables of `0401`, the 7 OTel exporter tables, the 5 dictionaries and `_migrations`; `otel_quarantine` contains the 7 OTel exporter tables. Any further objects in either database must be the exporter's helper objects recorded in `0402_otel.sql` (for example `otel_traces_trace_id_ts` and its materialized view); assert by name, not by total count (PLT-015 AC1) |
| `migrate_is_idempotent` | run twice | second run applies 0 migrations; row counts in `public._migrations` and `gitai._migrations` unchanged (PLT-015 AC2) |
| `org_bootstrap` | run with ORG_ID=X, ORG_NAME=A, then ORG_NAME=B | one `orgs` row, name `B` (PLT-015 AC3, NFR-002 AC1) |
| `updated_at_trigger` (FCT-003) | insert a `settings` row, sleep 10 ms in a new transaction, update value | `updated_at` increased |
| `every_table_has_updated_at_trigger` (FCT-003) | catalog query: base tables in `public` (except `_migrations`) lacking an `updated_at timestamptz NOT NULL` column or a trigger named `<table>_set_updated_at` | empty result |
| `trigger_on_every_table` | query `pg_trigger` joined to the table list | every base table with an `updated_at` column has `<table>_set_updated_at` |
| `check_constraints` | insert `repo_commits.tracking='foo'`; `api_keys` personal with null `person_id`; `jobs.kind='nope'` | each fails with a check violation (SQLSTATE 23514) (PLT-017 AC2) |
| `check_constraints_accept_amended_values` | insert `repo_commits.tracking='automation'`; `jobs.kind` = each of the 31 kinds in 09 §6.2, §10 E1 and §10 G36 item 5 | all succeed (PLT-007, ATT-001) |
| `fk_columns_indexed` | catalog query: foreign-key columns of every table with no index whose first column is that column | empty result (PLT-017 AC3) |
| `every_table_has_org_id` | Postgres: every base table except the deployment-level tables (09 §10 G34 item 2, G35, G36 item 7) has `org_id uuid NOT NULL`, except `jobs`, `job_schedules`, `agent_identities`, `audit_log` and `api_keys` (09 §10 G39 item 5), where it is nullable; ClickHouse: every table in `ch_db` except `_migrations`, dictionaries (`engine = 'Dictionary'`) and the OTel exporter tables and their helper objects has an `org_id UUID` column | holds (NFR-002 AC2) |
| `ch_timestamp_types` | `system.columns` in `ch_db` for columns of type `DateTime*`, excluding the OTel exporter tables and their helper objects (the trace-id helper uses plain `DateTime`) | every one is `DateTime64(3, 'UTC')` or `Nullable(DateTime64(3, 'UTC'))` (PLT-018 AC1, FCT-012) |
| `jobs_dedupe_partial_unique` | insert two `queued` jobs with the same `dedupe_key` | second fails (23505); after setting the first to `done`, a new `queued` one succeeds |
| `ch_dedupe_on_replay` | insert the same `fact_committed` row twice, `OPTIMIZE TABLE … FINAL` | `count()` = 1 (ING-010) |
| `ch_cli_logs_dedupe` | insert the same `cli_logs` row (same `org_id`, `event_ts`, `event_hash`) twice, `OPTIMIZE TABLE … FINAL` | `count()` = 1 (CMP-014) |
| `ch_session_events_dedupe` | insert the same `fact_session_events` row (same `org_id`, `session_id`, `event_key`) 3 times, `OPTIMIZE TABLE … FINAL` | `count()` = 1 (TRN-002) |
| `dictionary_loads` | insert a person and an email in Postgres, `SYSTEM RELOAD DICTIONARY {db}.dict_person_by_email` | `dictGet(..., 'person_id', tuple('a@x.com'))` returns the person id |
| `placeholders_all_replaced` | load both CH files, render with vars | no `{{` left |
| `dict_login_is_read_only` (NFR-025) | after `run`, connect as `CLICKHOUSE_PG_USER` | `SELECT count(*) FROM ch_dict_person` succeeds; `SELECT 1 FROM people`, `SELECT 1 FROM oauth_tokens` and `INSERT INTO settings …` each fail with SQLSTATE 42501 |
| `dict_views_hidden_from_runtime_login` (NFR-025, 09 §10 G49) | after `run`, connect with `DATABASE_URL` | `SELECT 1 FROM ch_dict_person` and `SELECT 1 FROM ch_dict_repo` each fail with SQLSTATE 42501 |
| `dict_login_password_rotates` (NFR-025) | `ensure_login` with password A, then B | connecting with A fails, with B succeeds; one role row |
| `dict_login_refuses_owner` | `ensure_login(pool, <MIGRATE_DATABASE_URL user>, _, "gitai_dict_reader")` | `Err`; the owner's password is unchanged |
| `runtime_login_rows_only` (NFR-026 AC1) | after `run`, connect with `DATABASE_URL` | `INSERT`, `UPDATE`, `DELETE`, `SELECT` on `settings` succeed; `CREATE TABLE x(i int)`, `ALTER TABLE settings ADD COLUMN y int`, `DROP TABLE settings`, `CREATE ROLE z` and `INSERT INTO _migrations …` each fail (42501) |
| `runtime_login_covers_later_tables` (NFR-026 AC2) | after `run`, as the owner create `CREATE TABLE t_later(org_id uuid NOT NULL)` (simulating a later task migration); connect with `DATABASE_URL` | `INSERT INTO t_later` succeeds |
| `migrate_requires_owner_url` | `run` with `MIGRATE_DATABASE_URL` unset | `Err` naming `MIGRATE_DATABASE_URL` |
| `ch_vars_uses_dict_login` | `ChVars::from_config` with `DATABASE_URL=postgres://gitai:gitai@…`, `CLICKHOUSE_PG_USER=gitai_dict`, `CLICKHOUSE_PG_PASSWORD=gitai_dict` | `pg_user == "gitai_dict"`; the rendered `0401` dictionaries contain `user 'gitai_dict'` and no `password 'gitai'` |
| `ch_vars_pg_host_override` | `ChVars::from_config` with `CLICKHOUSE_PG_HOST=pg.internal` and `DATABASE_URL` host `localhost` | `pg_host == "pg.internal"`; without the variable, `pg_host == "postgres"` |
| `migrate_rejects_changed_checksum` (integration, 09 §10 G24) | run, then change the stored checksum of `0401` in `public._migrations`, run again | rejects naming the file; nothing else applied |
| `migrate_cli_exit_codes` (integration) | run `main.ts migrate` as a child process with a valid env, then with `DATABASE_URL` removed | exit 0; non-zero with `missing DATABASE_URL` on stderr (PLT-013) |
| `split_ignores_semicolon_in_inline_comment` (unit) | `SELECT 1 -- note;` followed by `;` on the next statement line | one statement, `SELECT 1`, the comment dropped |
| `split_ignores_dashes_inside_quoted_value` (unit) | a rendered line `PASSWORD 'a\'b--c');` | one statement ending at the real `;`; the `--` inside the quoted value is not a comment |
| `render_rejects_unknown_placeholder` (unit) | `{{NOPE}}` | throws |
| `slug_from_name` and `percent_decoding` (unit) | `Acme (test)`, `a%40b` | `acme-test`, `a@b` |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `server/migrations/postgres/0401_init.sql`, `server/migrations/clickhouse/0401_init.sql` and `server/migrations/clickhouse/0402_otel.sql` exist with these exact names, are verified against the listed schema, and every difference is in the hand-off.
- [ ] `pnpm -C server/packages/core exec vitest run --project integration test/migrate.int.test.ts` exits 0 against `task stack:stores`.
- [ ] `pnpm exec eslint server/packages/core server/packages/api --max-warnings 0` and `task lint` (which runs the type check) exit 0.
- [ ] After T08 merges, `task migrate` (= `node server/packages/api/dist/main.js migrate`) exits 0 twice in a row on the compose stack; until then, the CLI test above is the proof.
- [ ] On a migrated stack, `psql postgres://gitai:gitai@localhost:5432/gitai -c '\dt'` lists 60 tables (the 59 in this file plus `_migrations`), and `curl -s 'http://localhost:8123/?query=SHOW%20TABLES%20FROM%20gitai' -u gitai:gitai` lists every ClickHouse table and dictionary in this file.
- [ ] `task db:types` leaves `server/packages/core/src/db/schema.generated.ts` unchanged.
- [ ] 09 §9 holds.
- [ ] Hand-off notes filled in; the PR's Evidence block is the real, unedited output of these commands, run on a committed tree (not retyped or summarised), and the PR description lists the Implements IDs.

## Out of scope
- OTel materialized views and the reconciliation of the OTel DDL against the exporter (T18, migration `1801`). Cube models, `dict_team`, `dict_repo_production` and `public_v1_*` views (T35). Seeding `agent_identities` (T24) or `job_schedules` (T05). ClickHouse users and passwords (T42). Later schema additions (each owning task, numbered per 09 §3.3 and using `IF NOT EXISTS` per 09 §10 A8).

## Hand-off notes
- Record the verification result and every deviation from 04 listed in Context in the PR so the integrator can update 04 later.
- T30: `updated_at` is Postgres `now()` (transaction start). Re-read a 5-minute overlap before the watermark to avoid missing rows committed late. CH copy tables use `ReplacingMergeTree(updated_at, is_deleted)`; write `is_deleted = 1` to remove a row (for example `note_ranges` of a superseded note version). `facts_sync_watermarks` is keyed by `table_name` only.
- T16: fill `event_hash` as defined in the ClickHouse file comment; it is part of the dedupe key. `cli_logs` dedupes on `(org_id, event_ts, event_hash)`; `event_hash` = lowercase hex SHA-256 of the canonical JSON of the log event object as received. `fact_checkpoint` includes `event_hash` in its sort key so two checkpoints of one file in the same millisecond don't collapse.
- T17: `fact_session_events.event_key` = `external_event_id` if present, else `"h_" + event_hash` of the source event.
- Every later task migration that creates an org-owned Postgres table must give it `org_id uuid NOT NULL` (no FK) and the row-level-security policy of 09 §10 G34 item 11 as corrected by G53 (deployment-level tables get neither), `updated_at timestamptz NOT NULL DEFAULT now()`, an index on each FK column, and `CREATE OR REPLACE TRIGGER <table>_set_updated_at BEFORE UPDATE … EXECUTE FUNCTION set_updated_at()` (FCT-003, PLT-017); the `0401` loops cover only the tables that exist at that point. Then run `task db:types` and commit the result. Integrators re-run `every_table_has_updated_at_trigger`, `fk_columns_indexed` and `rls_enabled_on_every_org_table` at each checkpoint.
- T05: `jobs` has `deadline_passed`, `rerun_requested`, `locked_at`, `locked_by`, `finished_at` for your queue semantics. The CHECK holds 33 kinds, so the `JobKind` array must have 33 members, not 35.
- T42: only the migrate Job gets `MIGRATE_DATABASE_URL`, whose user owns the schema and needs `CREATEROLE` (09 §10 G24); keep `CLICKHOUSE_PG_PASSWORD` in Key Vault. Create ClickHouse users per environment. On Azure they are operator-defined users with direct grants equal to the roles' contents and hold no role; the migrate Job runs as `gitai_admin`, which has access management (09 §10 G50 item 2). The roles `gitai_reader` and `gitai_quarantine_admin` are still created here.
- Every later task migration must run as the owner (it does: `api migrate`), so default privileges grant its new tables to `gitai_app_rw`. A table created any other way needs an explicit grant. The dictionary password still sits in ClickHouse's dictionary DDL, but it now only opens the five `ch_dict_*` views.
- Any later task that adds a Postgres view for a ClickHouse dictionary (T35's `dict_team`, T38's `v_repo_production_status` for `dict_repo_production`) must create it without `security_invoker` (owner rights) and follow it with `REVOKE ALL ON <view> FROM gitai_app_rw;` and `GRANT SELECT ON <view> TO gitai_dict_reader;` in its migration (09 §10 G49). Every other view is `WITH (security_invoker = true)`.
- T16, T17, T24, T30, T34 and every task that writes ClickHouse: every timestamp column is `DateTime64(3, 'UTC')` (09 §3.4), including `event_ts`; send ISO strings only with the setting described in T03's open question 4, or `YYYY-MM-DD HH:MM:SS.fff`.
- T18: the OTel exporter tables (both databases) and the four OTel fact tables exist after `0402`/`0401`; record any difference you find against the exporter in your `1801` and tell the integrator.
- T24, T31, T35: `repo_commits.tracking` accepts `automation`; `fact_landed_attribution.commit_class` holds only `tracked`, `bot`, `untracked`.
- T36, T39: `jobs.kind` already accepts `pr_attribution_render` and `seat_sync`; T47 and T48: it accepts their five kinds (09 §10 G36 item 5).
- T02: the compose `migrate` service command becomes the Node command in Interfaces item 5; the image must contain `server/migrations/` (set `MIGRATIONS_DIR`).
- Report to the integrator: 04 §3.4 says the exporter creates the OTel tables; this task creates them (09 §3.1, T18 `create_schema: false`). FCT-012 asks for monthly partitions on every table; the small ReplacingMergeTree tables are deliberately unpartitioned (see Context item 12). The tests that call `migrate.run` leave tables in the fixed `otel_quarantine` ClickHouse database; check this doesn't affect clean-stack checkpoint runs.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
1. **The seeded Postgres SQL names a Rust-era table.** `server/migrations/postgres/0401_init.sql` (section 8, the runtime role) ends its grants with `REVOKE INSERT, UPDATE, DELETE ON _sqlx_migrations FROM gitai_app_rw;`, and 09 §10 G24 text says "`_sqlx_migrations` is read-only to it". The TypeScript edition has no `_sqlx_migrations` table: 09 §10.0 (G24 row) says the in-house runner records `public._migrations`. Run unchanged on a database that lacks `_sqlx_migrations`, the seeded file fails with `relation "_sqlx_migrations" does not exist`. Options: (a) change that one token to `_migrations` in the seeded file (suggested default, and what the listing above already shows; safe because the TypeScript edition has never applied the seed, and the runner creates `public._migrations` before running any file); (b) have the runner also create an empty `_sqlx_migrations` table (dead table, rejected). Needs the owner's confirmation because migrations are "never edit". Until confirmed, record it in the hand-off and use option (a) in the PR.
2. **Where the migration files live at runtime.** 09 does not say how the compiled `dist/` finds `server/migrations`. Suggested default: resolve relative to the package, overridable with `MIGRATIONS_DIR`, and T02 copies `server/migrations/` into the image. Not a 09 contract change.
3. **`gitai-api migrate` naming.** 09 §10.0 (G24 row) writes the command as `node server/packages/api/dist/main.js migrate`; the compose seed still says `gitai-api migrate`. T02 adapts the compose file; this task only provides the subcommand.
4. **`jobs.kind` count.** The seeded CHECK has 33 kinds while 09 §10 G40 item 9 and T05 say 35. No kind is missing from any source (see Context item 10); if 35 is intended, a later migration must replace the CHECK. Suggested default: keep 33.
- **Audit 2026-12-02: items 1, 2 and 4 are RESOLVED.** Item 1: the seeded token was changed to `_migrations` before the repo starts (09 §10.8 TS13 item 5); no further confirmation is needed, use option (a). Item 2: `MIGRATIONS_DIR` is in 09 §7. Item 4: 09 §6.2 now states 33 job kinds.

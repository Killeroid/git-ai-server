# T35 — Cube models, `/api/cube` and `/v1/cube` proxies, security context

> Incorporates 09 §10 amendments: A4, A8, B2, C4, C5, D1, D3, E4, E5, G23, G29, G30, G34, G36, G39, G40, G43, G44, G47, G49, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M7 |
| Wave | 10 |
| Size | L |
| Depends on | T12, T16, T18, T30, T34, T38 |
| Blocks | T36, T39, T47 |
| Implements | DSH-033 (partly: Cube side), MET-049, MET-051, ORG-008, ORG-006 (partly: Cube dimensions), NFR-006, NFR-027 (partly: Cube query time behind the org overview), FUN-010 (Cube titles), DSH-003, DSH-004, DSH-005, DSH-006, DSH-007, DSH-008, DSH-009, DSH-010, DSH-011, DSH-012 (Cube half; dashboard half in T37), FCT-010, FCT-011 (`dict_team`, `dict_repo_production` only), MET-001 (Cube half), MET-002, MET-005, MET-008, MET-009, MET-010, MET-011, MET-012, MET-013, MET-016 (query half), MET-017, MET-018, MET-019, MET-020, MET-021, MET-024 (band dimension), MET-025, MET-026, MET-027, MET-028, MET-029, MET-030, MET-031, MET-032, MET-033, MET-034 (Cube measures; for MET-026 to MET-032 this is the capture part, dashboards are P2), MET-035, CST-006 (Claude Code part), MET-040, MET-041, MET-042, MET-043, PRV-003 (Cube half), PRV-004, PRV-005 (Cube half), PRV-007, PRV-009, PRD-011 (Cube half), TRN-013, ATT-012 (partly: the metric queries) |
| Branch | `task/T35-cube-models` |

**Goal:** Cube data models over ClickHouse that implement the 07 metrics and every `public_v1_*` cube the stock `git-ai analyze` needs, plus the `/api/cube/*` (CLI, `x-api-key`) and `/v1/cube/*` (web, session) proxies, with the per-person policy and the minimum team size enforced inside Cube.

**Done when:** every box in "Definition of done" is ticked; in short: `uv run deploy/cube/test/check_metric_ids.py` exits 0, `pnpm --filter @gitai/api exec vitest run cube` (every unit and integration test file whose path contains `cube`) passes, and `task test:e2e -- -k T35` passes.

## Goal
Build the semantic layer: Cube data models over ClickHouse that implement the metrics in `docs/07-metrics.md` and every `public_v1_*` cube and member that the stock `git-ai analyze` command needs, plus the two api proxies (`/api/cube/*` for the CLI with `x-api-key`, `/v1/cube/*` for the web with a session). The Cube security context enforces the per-person policy (D14, D22, D41) and the minimum team size (D47) inside Cube, not only in the UI. When this is done, `git-ai analyze query`, `git-ai analyze sessions pull` and `git-ai analyze sessions next` work against our server with a personal key, and the web can query every MVP dashboard metric.

## Read first
- SPECS.md §16 (MET), §17 (DSH), §18 (PRV), §15 FCT-010 and FCT-011, §14 PRD-011, §7 TRN-013.
- `docs/09-build-contracts.md` §1 (versions: Cube v1.3), §2 (you own `deploy/cube/`), §3.3 (migration numbering), §3.4 (ClickHouse tables and who writes them), §4.1 (error bodies), §4.2 (routes `/api/cube/*`, `/v1/cube/*` in `routes/cube.ts`), §5.1–§5.2 (Stores, settings, Principal, policy), §5.9 (`defineRoute`, resolvers), §7 (`CUBE_URL`, `CUBE_API_SECRET`), §9, §10 (A4, A8, B2, C4, C5, D1, D3, E4, E5).
- `docs/07-metrics.md`: all of it. Every internal measure implements one metric ID.
- `docs/05-client-api-contract.md` §8 (the CLI's Cube contract) and §0 F7.
- `docs/04-data-model.md` §3 (ClickHouse tables), §4 (cube list).
- `docs/tasks/T04-schemas-migrations.md` (ClickHouse table definitions and the `{{PG_HOST}}`-style placeholders the migration runner substitutes in dictionary sources).
- `docs/02-decisions.md` D11, D14, D22, D26, D33, D40, D41, D46, D47, D48.

## Context
**How the CLI calls Cube (05 §8):**
- `POST {base}/api/cube/load` with body `{"query": <Cube query>}` and header `x-api-key`. The CLI never sends a bearer token to this route.
- `GET {base}/api/cube/meta` with `x-api-key`.
- The CLI reads the top-level `data` array of flat row objects keyed `"<cube>.<member>"`. If the response has an `"error"` string field (any status) it fails hard. It never polls, so the server must block until Cube returns results (Cube's own REST API answers `{"error": "Continue wait"}` while a query is still running). Time out after 120 s.
- Query shapes the CLI uses: `timeDimensions` with one element; `dateRange` as a string (e.g. `"last 30 days"`) or a 2-element array; `order` as an array of `[member, "asc"]` or `[member, "desc"]` pairs; numeric `limit` and `offset`; `filters` like `{member, operator: "equals", values: [...]}` where values may include `""`.
- `git-ai analyze sessions pull` pages with `limit = min(50, remaining)` and `offset`, default order `[["public_v1_sessions.session_start_time","desc"]]`, default filter `public_v1_sessions.parent_session_id equals [""]` (top-level sessions only). It runs 3 enrichment queries per page (token usage, models, PR sessions); if one fails, the CLI warns and still exits 0. `sessions next` fetches the transcript from `public_v1_normalized_events` (limit 2000, ordered by `event_time`, `output_seq`).

**Required `public_v1_*` cubes and members (copy exactly; the names are the contract):**

| Cube | Dimensions | Measures |
|---|---|---|
| `public_v1_sessions` | `session_id`, `user_id`, `agent`, `repo_url`, `parent_session_id`, `child_session_count`, `session_start_time` (time), `session_end_time` | `total_generated_lines`, `total_deleted_lines`, `net_generated_lines`, `total_generated_sloc`, `total_committed_lines`, `total_pr_opened_lines`, `total_merged_lines`, `total_production_lines`, `total_checkpoints`, `total_events`, `total_usage_minutes` |
| `public_v1_token_usage` | `session_id` | `total_input_tokens`, `total_output_tokens`, `total_cache_read_tokens`, `total_cache_creation_tokens`, `total_reasoning_tokens`, `total_cost` |
| `public_v1_session_models` | `session_id`, `model` | `event_count` |
| `public_v1_pr_sessions` | `session_id`, `repo_url`, `pr_number` (must parse as an integer), `agent`, `model_raw` | `total_ai_lines` |
| `public_v1_normalized_events` | `session_id`, `event_kind`, `tool`, `tool_kind`, `model`, `target`, `text`, `summary`, `tool_input`, `tool_output`, `event_time`, `output_seq` | `count` |
| `public_v1_user_status` | `user_id`, `author_email` | `count` |
| `public_v1_pull_requests` | `opened_time` (time), `repo_url`, `state` | `ai_assisted_pull_requests`, `pull_requests` |
| `public_v1_production_hunks` | `repo_url`, `commit_sha`, `agent`, `model`, `production_time` (time) | `ai_lines`, `lines` |
| `public_v1_ai_checkpoint_events` | `session_id`, `tool`, `model`, `file_path`, `repo_url`, `checkpoint_time` (time) | `count`, `lines_added`, `lines_deleted` |
| `public_v1_repos` | `repo_id`, `repo_url`, `default_branch` | `count` |

**Internal cubes (names from 04 §4; SPECS DSH-004):** `Commits` (M01–M06), `Funnel` (M10–M13), `PullRequests` (M14 and PR-level dimensions), `Cost` (M30), `Sessions` (M40–M43), `Reviews` (M21–M25), `Delivery` (M20, M26–M29), plus the helper cube `Teams`. T39 adds `SeatCost` (M31) and `Spend` (M32, M33) in its own files. `Reviews` and `Delivery` are built now because their facts exist since M4; their dashboards are Phase 2 (SPECS MET-025 to MET-034).

**ClickHouse sources (database `gitai`, 09 §3.4; column lists in T04):** `gitai_events_raw`, `fact_committed`, `fact_checkpoint`, `fact_session_events`, `fact_token_usage` (ReplacingMergeTree keyed by `emitted_seq`: always read with `FINAL`), `fact_edit_decisions`, `fact_cc_cost`, `fact_active_time`, `fact_cc_api_errors`, `fact_landed_attribution` (columns include `commit_class`, `origin_kind`, `lines`, `sloc`), `fact_pr_snapshot`, `fact_pr_final`, `fact_pr`, `fact_pr_review`, `fact_pr_review_comment`, `fact_check_run`, `fact_push`, `fact_deployment`, `fact_seat_cost` (T39), copies `repo_commits`, `note_sessions`, `note_ranges` (ReplacingMergeTree with `is_deleted`: read with `FINAL` and `WHERE is_deleted = 0`), and dictionaries `dict_person`, `dict_person_by_email`, `dict_team_members`, `dict_repo`, `dict_repo_by_url` (T04) plus `dict_team` and `dict_repo_production` (you, step 3). Cube never reads Postgres (D46, FCT-010).

**Commit classes (07 §1.1, 09 §10 D1, D3):** `repo_commits.tracking` ∈ `tracked`, `bot`, `pending`, `untracked`, `merge`, `automation`. `fact_landed_attribution.commit_class` ∈ `tracked`, `bot`, `untracked` (no `merge` or `automation` rows). % AI (M01, M02) counts `tracked` and `bot` only. Coverage (M03, M04) is (`tracked` + `bot`) ÷ (`tracked` + `bot` + `untracked`); `pending`, `merge` and `automation` are in neither numerator nor denominator. Untracked lines are never human (MET-016).

**OTel facts:** T18 writes `person_id` as NULL in `fact_edit_decisions`, `fact_cc_cost`, `fact_active_time` and `fact_cc_api_errors`; resolve the person at query time with `dictGetOrNull('gitai.dict_person_by_email', 'person_id', tuple(lower(email)))`. Claude Code rows have `tool = 'claude_code'`.

**Per-person policy (SPECS PRV-003 to PRV-007, TRN-013):**
- Setting `per_person_views` (default `false`).
- A person-level member is any member that identifies a person: every `user_id`, `author_email`, `person_id`, `author_person_id`, `owner_person_id`, `reviewer_person_id`, `pusher_person_id`, plus any member marked `meta: { person_level: true }`.
- A query is "own-scoped" when every person-level member it uses appears in a filter with operator `equals` and values exactly `[<caller's person_id>]`.
- Rules, applied by `queryRewrite` (step 5):

| Principal | Flag off | Flag on |
|---|---|---|
| `personal` key | Cube adds `equals [person_id]` on each person-level member used (PRV-004) | same |
| `user` (web session or CLI bearer), role member | own-scoped: allowed; otherwise `per_person_disabled` (PRV-003) | same (PRV-005: members never see others) |
| `user`, org admin, or platform superuser or analyst with data access (`viewable_person_ids = null`) | allowed; the api audit-logs it (PRV-005, D63) | same |
| `user`, role manager | own-scoped: allowed; otherwise `per_person_disabled` (PRV-003) | allowed, with `in viewable_person_ids` added on every person-level member used (only the teams the manager manages in `team_managers` and their sub-teams, 09 §10 G34 item 10); the api audit-logs it (PRV-005) |
| `service` key | `per_person_disabled` (PRV-003) | `per_person_disabled` |

- `public_v1_normalized_events` (transcript text) is readable only by the session owner, org admins and platform superusers (not analysts), whatever the flag (TRN-013, 09 §10 C5, G34 item 10).
- Teams with fewer than `min_team_size` (default 5) members are reported as their nearest ancestor that is large enough, in every team-level result, whatever the flag (PRV-009, D47). A small team with no large-enough ancestor is left out of team-level results and counted only in org totals (09 §10 G39 item 11, the same rule as T31): its `effective_team_id` is NULL, and `queryRewrite` adds `effective_team_id IS NOT NULL` to every query that groups or filters by a team dimension. Queries without a team dimension (org totals) still include those rows.

**Multiple orgs (09 §10 G34, D63).** Security context gains `org_ids` (the request's org, or the platform scope for `/v1/platform/overview`) and `queryRewrite` adds `org_id IN org_ids` to every cube (ORG-008). `viewable_person_ids` follows 09 §10 G34 item 10 (admins and platform superusers/analysts: `null` = all). Add dimension `Commits.contributor_kind` (`member` or `external`) and `Commits.external_home_org` for ORG-006. Implements ORG-008, ORG-006 (partly).

**Cost accounting, budgets and export (09 §10 G40, D67).** Add cubes over `fact_session_cost` and `fact_commit_cost` (T50) for M34–M39 and M44, with person-level members under the usual rules. Enable Cube's SQL API (`CUBEJS_PG_SQL_PORT=15432`) with `checkSqlAuth` calling `POST /internal/cube/sql-auth` (you own this route), which accepts the org slug as user and an API key as password (personal `analyze:read`, or org `bi:read` with no person-level members) and returns the same security context as `/api/cube/load`. Check VQ10 (TLS and password access in Cube v1.3) and record the result. Implements DSH-033 (partly: Cube side), MET-049, MET-051.

**Build feedback (09 §10 G43 item 9).** T02's compose healthcheck for `cube` uses node `fetch` against `http://localhost:4000/readyz` (the image has no `wget` or `curl`); keep that endpoint working.

**Local SQL port (09 §10 G44).** In compose, Cube's SQL API (15432) is reached from the host at `127.0.0.1:15432` through T02's `host-ports` forwarder; `cube` itself publishes nothing. The forwarder accepts connections even when Cube is down, so check it with a query, not an open port (09 §10 G47).

## You own
- `deploy/cube/cube.js` (Cube config: `queryRewrite`, `contextToAppId`)
- `deploy/cube/model/cubes/*.yml` for every cube in step 4, except `SeatCost.yml` and `Spend.yml` (T39)
- `deploy/cube/test/seed.sql`, `deploy/cube/test/expected.json`, `deploy/cube/test/check_metric_ids.py` (09 §10 A6)
- `server/migrations/postgres/3501_ch_dict_team.sql` (Postgres view for the `dict_team` dictionary)
- `server/migrations/clickhouse/3501_cube_views.sql` (views, `dict_team`, `dict_repo_production`)
- `server/packages/api/src/routes/cube.ts` (replace the T08 stubs; keep `routes` and `onStartup` exported) and the route `POST /internal/cube/sql-auth` it implements
- `server/packages/api/src/cube-client.ts` (new file: JWT signing with `jose`, the "Continue wait" loop, the internal `load` function T36 calls; plain import, no registration line needed) and its tests `server/packages/api/src/cube-client.test.ts` (unit) and `server/packages/api/test/cube.int.test.ts` (integration)
- `tests/e2e/test_T35_cube.py`

## Interfaces you provide
- `POST /api/cube/load`, `GET /api/cube/meta`: exactly 05 §8. Auth: the `x-api-key` header only (a bearer token alone gives 401). Accepted principals: `personal` keys and `service` keys (`service` or `ci`), each with scope `analyze:read` (09 §10 B2). Error bodies follow 05: `{"error": "<message>"}` (09 §10 C4).
- `POST /v1/cube/load`, `GET /v1/cube/meta`: same request and success bodies, web session auth. Error bodies follow 09 §4.1: `{"error": {"code": "<code>", "message": "<text>"}}` with codes `unauthenticated` (401), `per_person_disabled` (403), `invalid_request` (400), `internal` (504 timeout uses code `internal` with message "Query timed out after 120 s").
- Success body of `load`: Cube's JSON with `data` at top level (`{"query": …, "data": [...], "annotation": …}`), never a `results` wrapper. Empty result: `200 {"data": []}` (plus Cube's other keys).
- `meta`: standard Cube meta `{cubes: [{name, measures[], dimensions[]}]}`. `/api/cube/meta` returns only the `public_v1_*` cubes; `/v1/cube/meta` returns all cubes. For a `Service` principal, person-level members are removed from the meta.
- TypeScript, in `@gitai/api` `cube-client.ts` (used by T36 for `/v1/me`):
  ```ts
  export interface CubeCaller { principal: Principal; org: Uuid }
  /** Signs the JWT, posts the query, loops on "Continue wait" up to `timeout_ms`, returns Cube's JSON body. Throws CubeError. */
  export function load(stores: Stores, caller: CubeCaller, query: JsonValue, timeout_ms: number): Promise<JsonValue>;
  export class CubeError extends Error { kind: "per_person_disabled" | "timeout" | "cube" | "http" }
  export const CUBE_LOAD_TIMEOUT_MS = 120_000;   // the timeout both load handlers pass
  ```
  `CubeError` is this package's own error class (09 §9 item 3); the route handlers translate it to `AppError` (step 6).
- Cube members documented in Context and step 4. Every measure has `meta.metric_id` (an 07 ID such as `M01`, or `compat` for `public_v1_*` measures that exist only for CLI compatibility).
- ClickHouse objects (step 3) that T36, T39 and T41 may read: `v_effective_team` (parameterized), `v_team_subtree`, `v_sessions`, `v_session_lines`, `v_normalized_events`, dictionaries `dict_team` and `dict_repo_production`.

## Interfaces you consume
- `resolveCli`, `resolveWeb`, `Principal`, `Role` from `@gitai/core` `auth` and `policy.perPersonEnabled`, `policy.viewablePeople` (T12, 09 §5.2); the resolvers `cliPrincipal`, `webPrincipal`, `org` (09 §5.9). Until T12 is merged, use a test double that returns a fixed `Principal`.
- `audit.record` and `settings.value` from `@gitai/core` for `per_person_views` and `min_team_size` (T03, 09 §5.1), inside `db.withOrg`.
- Cube REST API: `POST {CUBE_URL}/cubejs-api/v1/load`, `GET {CUBE_URL}/cubejs-api/v1/meta`, header `Authorization: <JWT>`.
- Postgres view `v_repo_production_status(org_id, repo_id, provider, configured)` (T38, migration `3801`, 09 §10 E4) as the source of `dict_repo_production`. T38 is wave 9 and merges before you in practice; ClickHouse doesn't check a dictionary's source when the dictionary is created, so your migration applies even if the view is missing, but `dictGet` fails until it exists.
- ClickHouse tables listed in Context (T04, T16, T17, T18, T24, T30, T34) and `fact_seat_cost` (T39, read only by T39's cubes).

## Steps
1. **Cube service config.** In `deploy/cube/` create `cube.js` and `model/cubes/`. The compose service from T02 must pass `CUBEJS_DB_TYPE=clickhouse`, `CUBEJS_DB_HOST`, `CUBEJS_DB_PORT=8123`, `CUBEJS_DB_NAME=gitai`, `CUBEJS_DB_USER`, `CUBEJS_DB_PASS`, `CUBEJS_API_SECRET=${CUBE_API_SECRET}`, `CUBEJS_DEV_MODE=false`, `CUBEJS_SCHEMA_PATH=model` (09 §10 F3). If any is missing, you may add the env entry under 09 §10 A4 (one line each) and list it in hand-off notes. The Cube ClickHouse user must not have access to `otel_quarantine` (OTL-010; T42 creates users).
2. **JWT** (`cube-client.ts`). Sign an HS256 JWT with `jose` `SignJWT` and `CUBE_API_SECRET` (`Secret.reveal()`), expiry 5 minutes (computed from `stores.clock.now()`), payload:
   ```json
   { "org_ids": ["<uuid>"], "principal": "user|personal|service", "person_id": "<uuid>|null",
     "role": "member|manager|admin|null", "platform_role": "superuser|analyst|operator|null",
     "viewable_person_ids": null, "can_read_transcripts": false,
     "per_person_views": false, "min_team_size": 5, "scopes": ["analyze:read"] }
   ```
   `org_ids` is the request org (`org` resolver), or the caller's platform scope for `/v1/platform/overview` (09 §10 G34 item 11). `role` is the membership role in the request org (from `OrgCtx.via`) for `user` and `personal`, `null` for `service`; `platform_role` comes from the principal's platform grants (09 §10 G36 item 1); `can_read_transcripts` is true for org admins and platform superusers. Read `per_person_views` and `min_team_size` from settings on every request (cache at most 30 s, keyed by org, with the clock from `stores.clock.now()`).
3. **Schema objects.**
   1. Postgres migration `3501_ch_dict_team.sql`: `CREATE OR REPLACE VIEW ch_dict_team AS SELECT t.org_id, t.id, t.name, t.parent_team_id, (SELECT count(*) FROM team_members m WHERE m.team_id = t.id)::int AS member_count FROM teams t;` followed by `REVOKE ALL ON ch_dict_team FROM gitai_app_rw;` and `GRANT SELECT ON ch_dict_team TO gitai_dict_reader;`. The view has no `security_invoker`: it runs with its owner's rights so the dictionary sees every org, and only `gitai_dict_reader` may read it (09 §10 G49). (ClickHouse dictionaries read Postgres through that read-only role, 09 §10 G23; the `{{PG_USER}}`/`{{PG_PASSWORD}}` placeholders carry its login)
   2. ClickHouse migration `3501_cube_views.sql`, every statement with `IF NOT EXISTS` or `CREATE OR REPLACE VIEW` (09 §10 A8), dictionaries using the same `{{PG_HOST}}`, `{{PG_PORT}}`, `{{PG_USER}}`, `{{PG_PASSWORD}}`, `{{PG_DB}}` placeholders as T04's dictionaries, `LAYOUT(COMPLEX_KEY_HASHED())`, `LIFETIME(MIN 240 MAX 300)`:
      - `dict_team (org_id UUID, id UUID, name String, parent_team_id Nullable(UUID), member_count UInt32)` from `ch_dict_team`, keyed by `(org_id, id)` (`COMPLEX_KEY_HASHED`, 09 §10 G34 item 11); look it up with `dictGet('gitai.dict_team', 'name', (org_id, team_id))`.
      - `dict_repo_production (repo_id UUID, provider String, configured UInt8)` from `v_repo_production_status` (09 §10 E4).
      - `v_effective_team(org_id, person_id, team_id, effective_team_id, effective_team_name)`, a parameterized view with `{min_size:UInt32}`: one row per `dict_team_members` membership; `effective_team_id = team_id` if `member_count >= min_size`, else the nearest ancestor with `member_count >= min_size` (walk up at most 5 levels with nested `dictGetOrNull('gitai.dict_team', 'parent_team_id', …)`); if none qualifies, `effective_team_id` and `effective_team_name` are NULL (09 §10 G39 item 11).
      - `v_team_subtree(org_id, root_team_id, person_id)`: one row per distinct (team, person) where the person is a member of the team or of any descendant up to 5 levels down. Used to filter a team page to the team and its sub-teams (DSH-014).
      - `v_sessions(org_id, session_id, external_session_id, person_id, agent, repo_url, parent_session_id, start_time, end_time)`: union of sessions in `fact_checkpoint` (has `person_id`) and `fact_session_events`; `argMax(person_id, event_ts)`, `min`/`max(event_ts)`; `parent_session_id` is `''` for top-level sessions, never NULL.
      - `v_session_lines(org_id, session_id, committed_lines, merged_lines, production_lines, pr_opened_lines)`: committed = Σ (`end_line − start_line + 1`) over `note_ranges FINAL` for the session (every commit with a note); merged = Σ `lines` in `fact_landed_attribution FINAL` where `origin_kind = 'ai'` and `commit_class IN ('tracked','bot')`; production = the same joined to `repo_commits FINAL` where `in_production_at IS NOT NULL`; pr_opened = Σ over PRs of the maximum `ai_lines` across that PR's `fact_pr_snapshot` rows for the session.
      - `v_normalized_events(org_id, session_id, owner_person_id, event_kind, tool, tool_kind, model, target, text, summary, tool_input, tool_output, event_time, output_seq)` over `fact_session_events FINAL` joined to `v_sessions` for the owner. Claude Code lines (`tool = 'claude_code'`): `JSONExtractString(raw_json, 'type')` gives `user` or `assistant`; `arrayJoin(JSONExtractArrayRaw(raw_json, 'message', 'content'))` gives the items; item `type` `text` → `event_kind = 'text'` and `text`; `tool_use` → `event_kind = 'tool_use'`, `tool` = `name`, `tool_input` = `input` (raw JSON string), `target` = `input.file_path` if present; `tool_result` → `event_kind = 'tool_result'`, `tool_output` = `content` truncated to 20,000 characters; `model` = `message.model`; `summary` = the first 200 characters of the text or tool name. Other agents: one row per line with `event_kind = 'raw'`, `text = raw_json`. `output_seq = row_number() OVER (PARTITION BY session_id ORDER BY event_ts, external_event_id, item index)`. Rows with `excluded = 1` (prompt exclusion, D25) appear once with `event_kind = 'excluded'` and NULL text fields.
   3. Run `task migrate` and check that `SELECT * FROM gitai.v_effective_team(min_size = 5) LIMIT 1` runs without error on an empty database.
4. **Cube files** in `deploy/cube/model/cubes/`, YAML, one cube per file named after the cube. Every cube has a hidden `org_id` dimension (`public: false`). Every measure has `meta: { metric_id: "<ID>" }`. Person-level dimensions have `meta: { person_level: true }`. Do not add measures other than those listed.
   - `public_v1_sessions.yml` on `v_sessions` left-joined to aggregates. Measures (metric ID): `total_generated_lines` = Σ `fact_checkpoint.lines_added` where `kind = 'ai_agent'` (M11); `total_deleted_lines` = Σ `lines_deleted`, same filter (`compat`); `net_generated_lines` = generated − deleted (`compat`); `total_generated_sloc` = Σ `lines_added_sloc` where `kind = 'ai_agent'` (M11); `total_committed_lines` from `v_session_lines` (`compat`); `total_pr_opened_lines` (M14); `total_merged_lines` (M02); `total_production_lines` (M27); `total_checkpoints` = count of distinct `(session_id, checkpoint_ts)` (`compat`); `total_events` = count of `fact_session_events` rows (`compat`); `total_usage_minutes` = Σ `fact_active_time.seconds` ÷ 60 joined on `fact_active_time.session_id = external_session_id` (M41). `user_id` = `toString(person_id)`, person-level. `child_session_count` = count of sessions whose `parent_session_id` equals this session. `parent_session_id` is `''` for top-level sessions.
   - `public_v1_token_usage.yml` on `fact_token_usage FINAL`: Σ `input_tokens`, `output_tokens`, `cache_read_tokens`; `cache_write_tokens` as `total_cache_creation_tokens`; `reasoning_output_tokens` as `total_reasoning_tokens` (all `compat`). `total_cost` (M30): for sessions whose `tool = 'claude_code'`, Σ `fact_cc_cost.cost_usd` joined on `fact_cc_cost.session_id = external_session_id`; otherwise Σ `est_cost_micro_usd / 1e6`. Never add both for one session (D11, MET-035). Title "API-equivalent cost".
   - `public_v1_session_models.yml` on `fact_checkpoint` grouped by `(session_id, model)`, `event_count = count()` (`compat`).
   - `public_v1_pr_sessions.yml` on `fact_pr_final FINAL` joined to `fact_pr FINAL` (number) and `dict_repo` (URL): `pr_number = toString(number)` (digits only), `model_raw = model`, `total_ai_lines` = Σ `landed_ai_lines` for merged PRs, else the latest `fact_pr_snapshot` `ai_lines` (M02).
   - `public_v1_normalized_events.yml` on `v_normalized_events`; hidden dimension `owner_person_id` (person-level); `count` (`compat`).
   - `public_v1_user_status.yml` on `dict_person` (`user_id` and `author_email`, both person-level; `count`, `compat`).
   - `public_v1_pull_requests.yml` on `fact_pr FINAL`: `pull_requests = count()` (`compat`), `ai_assisted_pull_requests = countIf(ai_share_landed > 0 OR ai_share_peak > 0)` (M01), `opened_time = opened_at`.
   - `public_v1_production_hunks.yml` on `fact_landed_attribution FINAL` joined to `repo_commits FINAL` where `in_production_at IS NOT NULL`: `ai_lines = sumIf(lines, origin_kind = 'ai')`, `lines = sum(lines)` (both M27), `production_time = in_production_at`.
   - `public_v1_ai_checkpoint_events.yml` on `fact_checkpoint` where `kind = 'ai_agent'`: `count`, `lines_added`, `lines_deleted` (M11).
   - `public_v1_repos.yml` on `dict_repo` (`count`, `compat`).
   - `Commits.yml` on `fact_landed_attribution FINAL` joined to `repo_commits FINAL`, `v_effective_team` and `v_team_subtree`:
     - `ai_share_landed` (M01) = `sumIf(lines, origin_kind = 'ai' AND commit_class IN ('tracked','bot')) / nullIf(sumIf(lines, commit_class IN ('tracked','bot')), 0)`;
     - `ai_share_landed_sloc` (M01, SLOC variant) = the same over `sloc`;
     - `landed_ai_lines` (M02) and `landed_ai_sloc` (M02, SLOC variant);
     - `coverage_commits` (M03) = `countDistinctIf(commit_sha, tracking IN ('tracked','bot')) / nullIf(countDistinctIf(commit_sha, tracking IN ('tracked','bot','untracked')), 0)` over `repo_commits` rows with `landed = 1`;
     - `pending_commits` (M03, shown beside coverage) = `countDistinctIf(commit_sha, tracking = 'pending')` over landed commits;
     - `coverage_lines` (M04) = `sumIf(lines, commit_class IN ('tracked','bot')) / nullIf(sumIf(lines, commit_class IN ('tracked','bot','untracked')), 0)`;
     - `agent_commit_share` (M05) = `countDistinctIf(commit_sha, tracking = 'bot') / nullIf(countDistinctIf(commit_sha, tracking IN ('tracked','bot')), 0)`;
     - `ai_share_commit_time` (M06) from `fact_committed` (Σ `ai_additions` ÷ (Σ `ai_additions` + Σ `human_additions`)), title "% AI at commit time (diagnostic)".
     - Dimensions: `repo_id`, `repo_url`, `effective_team_id`, `effective_team_name`, `agent`, `model`, `landed_week` (time, `landed_at`), `author_person_id` (person-level), hidden `scope_team_id` used only as a filter: its `sql` uses `FILTER_PARAMS.Commits.scope_team_id` to restrict rows to `author_person_id IN (SELECT person_id FROM gitai.v_team_subtree WHERE root_team_id = <value>)`. Join `v_effective_team` with `min_size = {SECURITY_CONTEXT.min_team_size}`.
     - Ratios return NULL (not 0) when the denominator is 0.
   - `Funnel.yml`: `edit_acceptance` (M10) = accepted ÷ (accepted + rejected) from `fact_edit_decisions` where `tool = 'claude_code'`; `gross_agent_output` (M11) = Σ `fact_checkpoint.lines_added` where `kind = 'ai_agent'`, title "Gross agent output (churn)"; `agent_churn_ratio` (M12) = M11 ÷ `v_session_lines.committed_lines` for the same sessions; `committed_unedited` (M13) = Σ `ai_accepted` ÷ Σ `ai_additions` from `fact_committed`; `committed_event_coverage` (M13) = landed commits with a `fact_committed` row ÷ landed commits (shown next to M13, MET-020). Dimensions: `effective_team_id`, `repo_url`, `agent`, `week` (time), `session_id`.
   - `PullRequests.yml` on `fact_pr_final FINAL` joined to `fact_pr FINAL`: `review_rejection` (M14) = `sum(rejected_ai_lines) / nullIf(sum(peak_ai_lines), 0)`; `peak_ai_lines` (M14), `landed_ai_lines` (M14), `rejected_ai_lines` (M14). Dimensions: `pr_id`, `repo_id`, `outcome`, `merge_method`, `agent`, `model`, `closed_week` (time), `effective_team_id`, `ai_share_landed` (number), `ai_share_band` = `multiIf(ai_share_landed IS NULL, NULL, ai_share_landed < 0.25, '0–25%', ai_share_landed < 0.75, '25–75%', '75–100%')`.
   - `Reviews.yml` on `fact_pr`, `fact_pr_review`, `fact_pr_review_comment`: `time_to_first_review_p50` (M21), `review_rounds_avg` (M22), `comments_per_100_lines` (M23), `comments_on_ai_rate` and `comments_on_human_rate` (M24; comments with `target_kind = 'untracked'` are in neither rate), `rubber_stamp_rate` (M25, PRs with at least 200 landed lines). Dimension `ai_share_band` as above.
   - `Delivery.yml`: `cycle_time_p50` and `cycle_time_p90` (M20), `ci_failure_rate` (M26), `lead_time_to_production_p50` (M27), `change_failure_rate` (M28), `throughput_per_engineer_week` (M29). Dimension `production_configured` = `dictGetOrDefault('gitai.dict_repo_production', 'configured', tuple(repo_id), 0)`. M27 and M28 return NULL for rows where `production_configured = 0` (PRD-011: "not configured" is never 0). `Delivery` has no person-level dimension (M29 is team level only).
   - `Cost.yml`: `api_equivalent_cost` (M30) with the same one-source-per-agent rule as `public_v1_token_usage.total_cost`; title contains "API-equivalent". Dimensions `tool`, `model`, `skill`, `mcp_server`, `effective_team_id`, `day` (time), and the person-level dimension `person_id` (resolved through `dict_person_by_email`; governed like every person-level member, so `/v1/me` can own-scope it).
   - `Sessions.yml`: `session_count` (sessions started in the period, used by `/v1/me`, own-scoped through the person-level dimension `person_id`); `active_ai_users_share` (M40) = distinct people with at least one agent session in the week (from `note_sessions` mapped to people, and `fact_active_time` mapped by email) ÷ the team's `member_count`; `active_time_seconds` (M41) = Σ `fact_active_time.seconds`; `sessions_without_code_share` (M42) = sessions seen in `fact_active_time` that have no AI lines in any note ÷ those sessions; dimension `adoption_week` (M43) per team = the first week where M40 ≥ 0.5 and stays ≥ 0.5 for that week and the next 3 weeks, NULL if never. Dimensions `effective_team_id`, `effective_team_name`, `week` (time). No person-level dimension.
   - `Teams.yml` on `v_effective_team` (parameterized with `min_size` from `SECURITY_CONTEXT.min_team_size`): dimensions `team_id`, `effective_team_id`, `effective_team_name`; no measures.
5. **`queryRewrite` in `cube.js`.** Implement in this order:
   1. Throw if `securityContext.org_ids` is missing or empty.
   2. Push `{member: "<cube>.org_id", operator: "equals", values: org_ids}` for every cube referenced in the query. Note-derived cubes filter through the repo's org (`repo_commits.org_id`), not the note's own `org_id`, so external contributors' notes count in the repo's org (09 §10 G36 item 9).
   3. Collect every member the query uses (`dimensions`, `measures`, `filters` recursively including `and` and `or`, `timeDimensions[].dimension`, `order` keys, `segments`). Determine the person-level ones from the cube metadata (`meta.person_level`) and the name list in Context.
   4. Apply the policy table in Context: personal key → add `equals [person_id]` on each person-level member used and on the cube's own person member (for `public_v1_sessions`, `user_id`); user principal → allow if own-scoped; or if `viewable_person_ids` is `null` (org admin, or platform superuser or analyst with data access, in either flag state); or if `per_person_views` is true and `role` is `manager` (then add `{member, operator: "equals", values: securityContext.viewable_person_ids}` for each person-level member used; an empty list matches nothing); otherwise throw `new Error('per_person_disabled')`; service principal → throw `per_person_disabled`.
   5. If the query references `public_v1_normalized_events` and `can_read_transcripts` is false (analysts included): throw `per_person_disabled` if `person_id` is null; else add `public_v1_normalized_events.owner_person_id equals [person_id]`.
   6. Queries without person-level members are allowed for every principal (aggregate rows).
   Also export `contextToAppId: ({ securityContext }) => 'org_' + [...securityContext.org_ids].sort().join('_')`.
6. **Proxy handlers** (`routes/cube.ts`, `cube-client.ts`). The `/api/cube/*` routes use `errorShape: "cli"` and the `/v1/cube/*` routes `errorShape: "api"` (09 §5.9); handlers throw `AppError` (`AppError.coded(status, code, message)`; for the CLI shape the rendered `error` string is the message) and never build error bodies by hand:
   - `POST /api/cube/load`: if the request has no `x-api-key` header → 401 `{"error":"x-api-key required"}` (even with a valid bearer token). `cliPrincipal`; an invalid, revoked or expired key → 401 `{"error":"invalid API key"}`; a principal whose `kind` is not `personal` or `service`, or a key without scope `analyze:read` → 403 `{"error":"API key lacks analyze:read"}`. Build the JWT. POST `{"query": body.query}` to Cube. Loop: if the response JSON has `error == "Continue wait"`, wait 500 ms (`setTimeout` from `node:timers/promises`) and repeat the same request; after 120 s in total (measured with `performance.now()`) → 504 `{"error":"Query timed out after 120 s"}`. Cube's `per_person_disabled` error → 403 `{"error":"Per-person data is disabled for this organisation"}`. Any other Cube error → 400 `{"error": <cube message>}`. On success return Cube's body unchanged.
   - Every JWT the proxies build carries `viewable_person_ids` from `policy.viewablePeople` (09 §10 G34 item 10): a JSON array, or `null` for `All`.
   - When a query by a manager, an org admin or a platform superuser or analyst used person-level members without being own-scoped (admins and platform roles in either flag state; managers only with the flag on), call `audit.record(tx, org, actor, "cube.person_query", <comma-separated cube names>, { query })` (inside `db.withOrg`) before returning.
   - `GET /api/cube/meta`: same auth as load; proxy `GET /cubejs-api/v1/meta`; keep only `public_v1_*` cubes; for `Service` principals remove person-level members.
   - `POST /v1/cube/load`, `GET /v1/cube/meta`: `webPrincipal` (principal `user`, role from `OrgCtx.via` for the request org). Same logic, but errors use the 09 §4.1 body (`per_person_disabled` → 403 code `per_person_disabled`). `/v1/cube/meta` returns every cube.
   - Log cube names, row counts and duration; never log query results.
7. **Metric ID check.** `deploy/cube/test/check_metric_ids.py` with PEP 723 inline metadata (`# /// script` with `dependencies = ["pyyaml==6.0.2"]`) so `uv run deploy/cube/test/check_metric_ids.py` works. Parse every YAML under `deploy/cube/model/cubes/`, collect `meta.metric_id` of each measure, and exit 1 if a measure lacks it, if a measure of a non-`public_v1_*` cube uses `compat`, or if an ID other than `compat` doesn't appear in `docs/07-metrics.md` (regex `\bM\d{2}\b`). Add a `cube:check` Taskfile target that runs it and add it to `task lint` (09 §10 A4: one line each).
8. **Seed data** (`deploy/cube/test/seed.sql`): a hand-computed data set for org `11111111-1111-1111-1111-111111111111`: 2 teams (team A with 6 members, team B with 3 members and parent A); landed commits: `tracked` C1 (60 AI of 100 lines), `tracked` C2 (0 AI of 50 lines), `bot` C3 (40 of 40 lines AI), `untracked` C4 (30 lines), `pending` C5, `merge` C6, `automation` C7 (15 lines, no fact rows); 2 sessions for person P1 and 1 for P2; token usage for a Claude Code and a Codex session; 1 merged PR with peak 100 and landed 70. Write the expected values to `expected.json`: `M01 = (60+40)/(100+50+40) = 0.526315789`, `M02 = 100`, `M03 = 3/4 = 0.75`, `M04 = 190/220 = 0.863636364`, `M05 = 1/3 = 0.333333333`, `M14 = 30/100 = 0.3`.
9. Write the tests below, then make them pass.

## Rules and edge cases
- Numbers may come back from Cube as strings; that's fine for the CLI.
- Never return `{"results": [...]}`; the CLI doesn't support it.
- `parent_session_id` is `''` for top-level sessions, never NULL. `pr_number` is digits only.
- Cube has one data source (ClickHouse); no cube's `sql` references Postgres (FCT-010).
- Transcript text appears only in `public_v1_normalized_events`.
- Ratios with a zero denominator return NULL, never 0 or infinity.
- `fact_token_usage`, the `repo_commits`/`note_sessions`/`note_ranges` copies and every ReplacingMergeTree fact are read with `FINAL` (copies also with `is_deleted = 0`).
- Do not log query results; log cube names, row counts and duration.

## Tests to write
| Test | Covers | Input | Expected |
|---|---|---|---|
| `test_T35_meta_lists_public_cubes` (e2e) | DSH-003, DSH-008 | `GET /api/cube/meta` with a personal key | the 10 `public_v1_*` cubes, each with every member in Context; no internal cube |
| `test_T35_internal_cubes_present` (e2e) | DSH-004, DSH-011 | `GET /v1/cube/meta` as admin | cubes `Commits`, `Funnel`, `PullRequests`, `Cost`, `Sessions`, `Reviews`, `Delivery`, `Teams` present; every internal measure has `meta.metric_id` |
| `check_metric_ids.py` | MET-001, DSH-011 | the model folder; then a temporary copy with one measure lacking `metric_id` | exit 0; exit 1 |
| `test_T35_seed_metrics` (e2e) | DSH-012, MET-008 to MET-012, MET-016, MET-021 | load `seed.sql`; query each value in `expected.json` through `/v1/cube/load` as admin; also recompute M01, M03, M14 with `ch_query` straight from the fact tables | Cube values equal `expected.json` and the recomputed values (counts exact, ratios within 1e-9) |
| `test_T35_dimensions` (e2e) | MET-002 | M01 grouped by `repo_id`, `effective_team_id`, `agent`, `model`, `landed_week` | each query returns rows; `landed_ai_lines` per group sums to the ungrouped total |
| `test_T35_sloc_variant` (e2e) | MET-005 | seed commit with 10 AI lines of which 3 blank or comment (`sloc = 7`) | `landed_ai_lines` 10, `landed_ai_sloc` 7 |
| `test_T35_cost_one_source` (e2e) | MET-035 | Claude Code session with OTel cost 1.20 and TokenUsage 1.10; Codex session TokenUsage 0.50 | `Cost.api_equivalent_cost` = 1.70 |
| `test_T35_not_configured_lead_time` (e2e) | PRD-011 | repo without a production deployment | `Delivery.lead_time_to_production_p50` is null and `production_configured` = 0 |
| `continue_wait_loop` (vitest unit, `src/cube-client.test.ts`) | DSH-006 | fake Cube (a local `node:http` server standing in for `CUBE_URL`) returns `{"error":"Continue wait"}` twice then data | data returned; 3 calls made |
| `continue_wait_timeout` (vitest unit) | DSH-006, NFR-006 | fake Cube always "Continue wait", `timeout_ms` 2000 | `CubeError` with `kind = "timeout"`; handler maps it to 504 with a string `error` |
| `production_timeout_is_120s` (vitest unit) | NFR-006 | spy on `load` and inspect the `timeout_ms` the `/api/cube/load` and `/v1/cube/load` handlers pass | `120_000` (`CUBE_LOAD_TIMEOUT_MS`) for both |
| `funnel_titles_not_rejection` (vitest integration, `test/cube.int.test.ts`, reads `/v1/cube/meta`) | FUN-010 | admin session | `Funnel.gross_agent_output` and `Funnel.agent_churn_ratio` titles contain "churn" and neither contains "reject" |
| `test_T35_cli_requires_api_key` (e2e) | DSH-005 | `/api/cube/load` with a valid bearer token and no `x-api-key`; a revoked key; a key without `analyze:read` | 401; 401; 403, each with a string `error` |
| `test_T35_cli_query_shapes` (e2e) | DSH-007 | the `sessions pull` query (limit 50, order by start time desc, `parent_session_id equals [""]`); then `dateRange: "last 30 days"` | top-level sessions newest first; only rows from the last 30 days |
| `test_T35_service_key_person_member_denied` (e2e) | PRV-003 | flag off; service key queries `public_v1_sessions.user_id` | 403, body has a string `error` |
| `test_T35_member_grouped_by_person_denied` (e2e) | PRV-003 | flag off; member, manager and admin sessions query `Commits.ai_share_landed` grouped by `Commits.author_person_id` via `/v1/cube/load` | member and manager: 403 with code `per_person_disabled`; admin: 200 and one `cube.person_query` audit row (D63) |
| `test_T35_personal_key_own_rows` (e2e) | PRV-004 | flag off; P1's personal key queries `public_v1_sessions` with `user_id`; then filters `user_id equals [P2]` | only P1's 2 sessions; then 0 rows |
| `test_T35_member_flag_on_denied` (e2e) | PRV-005 | flag on; member P2's session queries person-level rows for P1 | 403 `per_person_disabled` |
| `test_T35_manager_flag_on_audited` (e2e) | PRV-005 | flag on; manager carol (in `team_managers` for team X only) queries `Commits.author_person_id` | rows only for people in X and its sub-teams; one `audit_log` row `cube.person_query` |
| `test_T35_analyst_normalized_events_denied` (e2e) | TRN-013 | platform analyst with data access queries `public_v1_normalized_events` for another person's session | 0 rows or 403, never the events |
| `test_T35_org_filter` (e2e) | ORG-008 | data in two orgs; a member of org A queries M01 | only org A's rows count |
| `test_T35_own_scoped_allowed` (e2e) | PRV-006 | flag off; member queries `Commits.landed_ai_lines` filtered `author_person_id equals [self]` | 200 with own rows |
| `test_T35_transcript_owner_only` (e2e) | TRN-013 | P2's personal key queries `public_v1_normalized_events` for P1's session; then P1's key; then an admin session | 0 rows; P1's events; admin gets the rows |
| `test_T35_small_team_rollup` (e2e) | PRV-009 | query `Commits.ai_share_landed` by `effective_team_name` | team B (3 members) appears as team A; with `min_team_size = 2` B has its own row |
| `test_T35_cube_jwt_enforced` (e2e) | PRV-007 | sign a member JWT with `CUBE_API_SECRET` in the test and call Cube directly with a person-level query | Cube returns an error containing `per_person_disabled` |
| `test_T35_git_ai_analyze` (e2e) | DSH-009 | a dev with ingested sessions runs `git-ai analyze query`, `git-ai analyze sessions pull`, `git-ai analyze sessions next <id>` and `git-ai analyze docs` with their personal key in `GIT_AI_API_KEY` | all exit 0; `pull` lists only the dev's sessions; `next` prints events in order |
| `test_T35_dictionaries` (e2e) | FCT-011 | after `task migrate` and seed | `dictGet` on `dict_team` and `dict_repo_production` returns rows |
| Cube SQL from the host (shell check in the PR, 09 §10 G47) | DSH-033 | `task stack:up` with the `cube` profile, then `psql "host=127.0.0.1 port=15432 user=<org slug> password=<bi:read key>" -c 'select 1'` | prints `1`; with the `cube` profile down the same command fails |
| `test_T35_no_postgres` (lint, inside `check_metric_ids.py`) | FCT-010 | grep the model folder and `cube.js` for `postgres` | no matches |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `uv run deploy/cube/test/check_metric_ids.py` exits 0.
- [ ] `pnpm --filter @gitai/api exec vitest run cube` exits 0 (with `task stack:stores` running).
- [ ] `task test:e2e -- -k T35` exits 0.
- [ ] `task stack:up` starts Cube healthy and `curl -s -H "x-api-key: $KEY" https://gitai.localtest.me/api/cube/meta` lists the 10 `public_v1_*` cubes.
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, `task test`).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs; its Evidence block is the real, unedited output of the Definition-of-done commands run on a committed tree (never retyped).

## Out of scope
- `SeatCost` and `Spend` cubes (T39).
- Dashboard pages (T37) and non-Cube dashboard endpoints (T36).
- Line survival cubes (M15, M16; Phase 2).
- Cube pre-aggregations and Cube Store (D35: not needed).
- OTel cost for tools other than Claude Code (needs a fact table that doesn't exist yet; see hand-off).

## Hand-off notes
- T36 and T37 query metrics through `/v1/cube/load` with the cube and member names in step 4; T36 calls `load` from `cube-client.ts` for `/v1/me`.
- T39 adds `SeatCost.yml` and `Spend.yml` under the same rules (hidden `org_id`, `meta.metric_id`, ClickHouse only); `queryRewrite` covers new cubes automatically.
- Record: any env var you added to the compose file; the final list of person-level members; p95 latency of the `test_T35_seed_metrics` queries.
- Decided (owner, 2026-10-29, D58): exactly 0.25 is in `25–75%` and exactly 0.75 in `75–100%`; M12's denominator is `v_session_lines.committed_lines` (every noted commit of the session, any branch). Open questions (SPECS §17.4, §20.4): whether OTel `session.id` equals `external_session_id` (the M30 and M41 joins assume it does); CST-006's case of a non-Claude tool switched to OTel cost (no fact table holds that cost yet).
- Plan note for the integrator: `dict_repo_production` reads T38's view (09 §10 E4), but 08 doesn't list T38 as a dependency of T35.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- `deploy/cube/cube.js`, the YAML cubes, the ClickHouse and Postgres migrations, `check_metric_ids.py`, the seed data and all Python e2e tests are language-neutral and unchanged. `cube.js` is Cube's own JavaScript configuration, not server code: its `throw new Error('per_person_disabled')` is how Cube reports a rewrite failure and stays (09 §9 item 3 applies to `server/packages`). The api detects that message and maps it to `per_person_disabled` (step 6).
- File name: `cube-client.ts` is kebab-case because `cube_client` is not a contract name in 09 §2 (the snake_case rule applies only to route modules, job kinds and ingest modules). T36 imports it as `../cube-client.js`.
- `POST /internal/cube/sql-auth` (G40 item, owned here) has no row in 09 §4.2; implement it in `routes/cube.ts` as an internal route with `errorShape: "api"`.
- Timers: the "Continue wait" loop waits in wall-clock time on an external service, not on the injected clock; it uses `performance.now()` and `node:timers/promises`, which 09 §9 item 3 allows (only `new Date()` and `Date.now()` without argument are forbidden). The JWT expiry uses `stores.clock.now()`.

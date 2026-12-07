# T40 — Admin API and pages

> Incorporates 09 §10 amendments: D1, F1, F6, G9, G13, G26, G28, G30, G31, G34, G35, G36, G37, G39, G40, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M7 |
| Wave | 12 |
| Size | L |
| Depends on | T13, T17, T18, T24, T27, T31, T38, T39 |
| Blocks | T48 |
| Implements | IDN-040, IDN-041 (partly: UI and API), ORG-011 (partly: the org settings page), ADM-014 (admin half; the Entra half is T10), ADM-001, ADM-002, ADM-003, ADM-004, ADM-005, ADM-006, ADM-007 (api and page), ADM-009 (partly: the `/admin/otel` page; the onboarding routes are T47's, 09 §10 G36 item 12), ADM-010 (incl. the match preview, AC2), ADM-012, ADM-013 (page), ADM-016 (all pages except `/admin/erasure`, which is T41's), PRV-002, PRV-009 (partly: the admin setting in the web app), RET-012 (partly: the `leaver_processing_days` setting in the web app), PRV-018 (admin actions and settings changes), RET-001 (admin edits audited), PRV-017 (partly: admin edit of the exclusion list), PLT-020 (partly: the audit-log route), PRD-001 (partly: the production-config admin API) |
| Branch | `task/T40-admin` |

**Goal:** One admin API and set of `/admin` pages for settings (including `per_person_views`), the prompt exclusion list, agent and bot identities, repo aliases, the identity queue, OTel source onboarding, production-signal configuration, the audit log and coverage, with every change audit-logged and every route closed to non-admins.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:e2e -- -k T40` and `pnpm -C web exec playwright test tests/admin` pass.

## Goal
Give admins one place to run the system: settings (including the `per_person_views` flag), the prompt exclusion list, agent and bot identities, repo aliases, the identity queue (unmatched emails and GitHub logins), OTel source onboarding, production-signal configuration, the audit log, and coverage and client health. Every change is audit-logged in the same transaction. Non-admins get 403 on every route here.

## Read first
- SPECS.md §19 (ADM-001 to ADM-016), §18 (PRV-002, PRV-018), §21 RET-001, §8 (OTL-009, OTL-014 onboarding).
- `docs/09-build-contracts.md` §3.2, §4.1, §4.2 (your routes in `routes/admin.ts`), §4.3 (your pages under `/admin`), §5.1 (settings keys and defaults, `audit::record`), §5.2, §5.9 and §10 G36 item 1 (`requireOrgAdmin`), §6.2 (`otel_quarantine_replay`, `identity_sync`), §9, §10 (D1, F1, F6).
- `docs/04-data-model.md` §1.1 (identity tables), §1.4 (`agent_identities`, `repo_aliases`, `repo_production_config`), §1.6 (`otel_sources`, `settings`).
- `docs/02-decisions.md` D14, D22, D25, D33, D34, D41, D43, D47, D53.
- `docs/tasks/T13-web-shell.md` "Interfaces you provide" (`apiGet`, `apiSend`, `AuthGate`), `docs/tasks/T18-otel-pipeline.md` (`allow_list` shape), `docs/tasks/T31-coverage-api.md` (`/v1/coverage`, `/v1/clients`), `docs/tasks/T38-production-providers.md` (`productionConfig.validate`), `docs/tasks/T39-cost-views.md` (`seatCosts.validate`).

## Context
- Pages act on the request's org (09 §10 G34, D63). Admin = `org_memberships.role = 'admin'` in that org (from the org's Entra admin group or a manual override, T10, IDN-040).
- **Settings** (09 §5.1, complete list): `per_person_views`, `min_team_size`, `production_environments`, `github_backfill_days`, `prompt_exclusion_patterns`, `untracked_grace_hours`, `late_note_reconcile_days` (09 §10 G28), `seat_costs`, `low_coverage_threshold`, `retention_days.transcripts`, `retention_days.review_bodies`, `retention_days.raw_uploads`, `retention_days.quarantine`, `personal_key_days`, `leaver_processing_days` (09 §10 G31), `pending_upload_hold_days`, `pending_upload_quota_mb`, `join_request_retry_days` (09 §10 G35, G36 item 14). Only these keys exist.
- `per_person_views` is governed by D22 (enabled only after HR, legal and works-council sign-off). Since D63 the flag controls managers only; org admins already see person-level data (audit-logged). The UI shows a confirmation step with the sentence "Turn on per-person views for managers only after HR, legal and works-council sign-off (D22). Org admins already see person-level data, audit-logged.", requires typing `ENABLE`, and the change is audit-logged with `action = "settings.per_person_views"` and `{old, new}` (PRV-002).
- **Agent identities** (D43, 09 §10 D1): rows `(match_kind author_email|committer_email|login|trailer, pattern, agent, source upstream|github|manual, enabled)`. `agent = 'automation'` marks non-AI automation (Dependabot, Renovate, `github-actions[bot]`). T24 seeds `upstream` and `github` rows; admins add `manual` rows and can disable any row. Patterns are case-insensitive exact matches, or suffix matches when they start with `*` (e.g. `*+copilot@users.noreply.github.com`).
- **Repo aliases** (D53): `(url_key, repo_id, source fork|redirect|manual)`. Admins add `manual` aliases.
- **Identity queue**: `person_emails` rows with `person_id IS NULL`, and `github_accounts` rows with `person_id IS NULL`. Resolving links them to a person; facts pick the link up at query time through the dictionaries and the next `facts_sync`.
- **OTel sources** (D34): `otel_sources(service_name, status pending|onboarded, allow_list, person_attribute, cost_source, …)`; `allow_list` shape `{"resource": [...], "metrics": [...], "logs": [...], "traces": [...], "keep_log_body": false}` (T18). Onboarding stores the allow-list and enqueues `otel_quarantine_replay {service_name}`. The collector's routing is deployed config (T18), so the page also shows the YAML snippet the operator must add.
- **Content attributes** never allowed in an allow-list (OTL-009, ADM-009): any attribute key whose lower-cased name contains `prompt`, `response`, `tool_input`, `tool_output`, `tool_content`, `raw_body` or `body`, and `keep_log_body: true`.
- **Production config** (D33): `repo_production_config(repo_id NULL = org default, provider, params)`.
- T38 and T39 are merged before you start (both are dependencies). Validate production-provider config with `await productionConfig.validate(provider, params)` (T38, `@gitai/core`) and the `seat_costs` setting with `seatCosts.validate(value)` (T39, `@gitai/core`) before saving; a validation error is returned as 400 `invalid_request` with the validator's message.

**Multiple orgs (09 §10 G34, D63).** Admin pages and routes act on the request's org. `/admin/settings` shows each setting's source (org, deployment or built-in) and lock state, a "reset to deployment default" action (`DELETE /v1/admin/settings/{key}`), and disables locked keys (409 `setting_locked`). New: `PUT /v1/admin/people/{id}/role` (IDN-040) and `GET/POST/DELETE /v1/admin/teams/{id}/managers` (IDN-041) with an admin page showing which entries came from Entra; every change audit-logged. Agent identities show deployment-wide rows (read-only, can be disabled for the org) and org rows. Implements IDN-040, IDN-041 (partly: UI and API), ORG-011 (partly: the org side).

**Onboarding without directory sync (09 §10 G35, D64).** Admin pages link to T48's pages (members, invites, CSV import, email domains, join requests, sign-in methods). Team pages show `manual` teams with edit actions (T48 routes) and Entra teams read-only.

**Consistency resolutions (09 §10 G36).** Admin routes declare the resolver `requireOrgAdmin` (item 1: membership `admin` in the request org, or a platform superuser with data access; platform operators and analysts get 403). The identity queue lists unlinked emails and GitHub logins that appear in the request org's data, and links may target only people with a membership in that org (platform superusers: any); people search returns the org's members and its external contributors (item 12). Org admins add org agent-identity rows and disable deployment rows; deployment rows are managed by T47 (item 12). OTel source onboarding is a platform action (`GET /v1/platform/otel-sources`, `POST /v1/platform/otel-sources/{service_name}/onboard`, T47), so this task no longer has `/v1/admin/otel-sources`. Settings use `settings.get(tx, org, key)` returning `{value, source, locked}` (item 14), and the validators below are reused by T47 for deployment values. Pages live under `web/src/app/o/[slug]/` (item 18).

**Owner answers of 2026-10-30 (09 §10 G37, D65).** The settings routes (`GET /v1/admin/settings`, `GET`, `PUT`, `DELETE /v1/admin/settings/{key}`) also accept an org API key with scope `admin:settings` in its org; same validation, same audit rows (actor = the key). Locked keys still return 409.

**Cost accounting, budgets and export (09 §10 G40, D67).** The admin settings page validates the new keys `cost_allocation_days` (7–400) and `unlanded_settle_days` (1–90). The budgets page itself is T50's.

## You own
- `server/packages/api/src/routes/admin.ts` (replace T08 stubs; keep `routes` and `onStartup` exported) and its unit tests `src/routes/admin.test.ts`
- `web/src/app/o/[slug]/admin/page.tsx` and `web/src/app/o/[slug]/admin/{settings,identity,agents,teams,repos,otel,audit,coverage}/page.tsx` (09 §10 G36 item 18)
- `web/src/components/admin/*`
- `tests/e2e/test_T40_admin.py`, `web/tests/admin/*.spec.ts`

`/o/[slug]/admin/erasure` belongs to T41; `/o/[slug]/admin/{members,join-requests,sign-in}` belong to T48.

## Interfaces you provide
All routes: `requireOrgAdmin` (09 §10 G36 item 1; 401 `unauthenticated` without a session, 403 `forbidden` for members and managers); mutations need `X-Requested-With: gitai-web`; every mutation calls `audit.record(tx, org, actor, action, target, details)` inside the same transaction, with the action names below.

| Route | Request | Response | Audit action |
|---|---|---|---|
| `GET /v1/admin/settings` (09 §10 G34 item 9) | – | `{"items": [{"key","value","source","locked"}]}` for every known key; `source` is `org`, `deployment` or `builtin` | – |
| `DELETE /v1/admin/settings/{key}` (09 §10 G34 item 9) | – | 204; the org row is removed so the key inherits; locked key → 409 `setting_locked` | `settings.<key>` with `{old, new: null}` |
| `GET /v1/admin/settings/{key}` | – | `{"key": "...", "value": <json>, "default": <json>}`; the default when never set; unknown key → 404 `not_found` | – |
| `PUT /v1/admin/settings/{key}` | `{"value": <json>}` | same as GET; unknown key → 404; invalid value → 400 `invalid_request`, value unchanged | `settings.<key>` with `{old, new}` |
| `GET /v1/admin/agent-identities` | – | `{"items": [{"id","match_kind","pattern","agent","source","enabled"}]}` | – |
| `POST /v1/admin/agent-identities` | `{"match_kind","pattern","agent"}` | 201, the created item (source `manual`) | `agent_identity.create` |
| `DELETE /v1/admin/agent-identities/{id}` | – | 200 `{"id","result":"deleted"}` for the org's own `manual` rows; `{"id","result":"disabled"}` for deployment-wide rows (inserts `org_disabled_agent_identities(org_id, agent_identity_id)`; the row itself is unchanged, 09 §10 G36 item 12) | `agent_identity.delete` or `agent_identity.disable` |
| `GET /v1/admin/repo-aliases` | – | `{"items": [{"url_key","repo_id","repo_full_name","source"}]}` | – |
| `POST /v1/admin/repo-aliases` | `{"url","repo_id"}` | 201, the created item (`url_key` from `urlKey(normalizeRepoUrl(url))` from `@gitai/compat`); an existing `url_key` → 409 `conflict` | `repo_alias.create` |
| `DELETE /v1/admin/repo-aliases/{url_key}` | – | 204 (only `manual`; others → 409) | `repo_alias.delete` |
| `GET /v1/admin/identity-queue` | – | `{"emails": [{"email","source","first_seen_at","occurrences"}], "github": [{"github_user_id","login","first_seen_at"}]}` | – |
| `POST /v1/admin/identity-queue/resolve` | `{"kind":"email","email","person_id"}` or `{"kind":"github","github_user_id","person_id"}` | 204 | `identity.resolve` |
| `GET /v1/admin/people?q=<text>` (09 §10 F1) | – | `{"items":[{"person_id","display_name","email"}]}`: the request org's members and external contributors whose name or email contains `q` (case-insensitive), max 20 (09 §10 G36 item 12) | – |
| `POST /v1/admin/prompt-exclusion/preview` (09 §10 G26) | `{"patterns": ["..."]}` | `{"items": [{"pattern","repos": [{"repo_id","full_name","via_alias"}]}]}`, using `ExclusionMatcher` (`@gitai/core` `exclusion`, T16) against every `repos.url_normalized` and every `repo_aliases` URL (`via_alias = true` when only the alias matched); read-only | – |
| `PUT /v1/admin/teams/{id}/parent` (09 §10 G13) | `{"parent_team_id": "uuid" or null}` | 200 `{"team_id","parent_team_id","parent_source":"admin"}`; unknown team or parent → 404 `not_found`; a parent that would create a cycle (the team itself or any of its descendants) → 409 `conflict` | `team.parent_set` |
| `PUT /v1/admin/people/{id}/role` (09 §10 G34 item 10, IDN-040) | `{"role": "member" or "manager" or "admin"}` or `{"role": null}` | 200 `{"person_id","role","role_source"}`; with a role, sets the person's membership role in the request org with `role_source = manual`; with `null`, clears the override (`role_source = entra`, the sync applies the Entra role next run); a person with no membership in the org → 404 `not_found` | `membership.role_set` or `membership.role_cleared` |
| `GET /v1/admin/teams/{id}/managers` (IDN-041) | – | `{"items": [{"person_id","display_name","source"}]}` (`source` is `entra` or `manual`) | – |
| `POST /v1/admin/teams/{id}/managers` (IDN-041) | `{"person_id"}` | 201 `{"team_id","person_id","source":"manual"}`; the person must be a member of the request org, else 400 `invalid_request`; an existing row → 200 unchanged | `team.manager_add` |
| `DELETE /v1/admin/teams/{id}/managers/{person_id}` (IDN-041) | – | 204 for a `manual` row; an `entra` row → 409 `conflict` (change it in Entra); unknown → 404 | `team.manager_remove` |
| `GET /v1/admin/audit-log?from&to&action&actor&limit=100&cursor` | – | `{"items": [{"at","actor_person_id","actor_name","action","target","details"}], "next_cursor"}`, newest first | – |
| `GET /v1/admin/production-config` | – | `{"default": {"provider","params"} or null, "repos": [{"repo_id","repo_full_name","provider","params"}]}` | – |
| `PUT /v1/admin/production-config` | `{"repo_id": "uuid" or null, "provider": "github_deployments", "release_tag", "branch" or "api", "params": {}}` | the saved row; invalid provider or params → 400 | `production_config.set` |

Validation per settings key: boolean for `per_person_views`; integer ≥ 1 for `min_team_size`, `untracked_grace_hours`, `late_note_reconcile_days`, `github_backfill_days`, `personal_key_days`; integer ≥ 1 or `null` for `retention_days.*`; integer from 1 to 60 or `null` for `leaver_processing_days`; number in [0, 1] for `low_coverage_threshold`; array of non-empty strings for `production_environments` and `prompt_exclusion_patterns` (each pattern must compile with `ExclusionMatcher` from `@gitai/core` `exclusion`, T16, 09 §10 G5); `seat_costs` through `seatCosts.validate` (T39); integer from 0 to 60 for `pending_upload_hold_days`, from 1 to 10,000 for `pending_upload_quota_mb` and from 1 to 365 for `join_request_retry_days` (09 §10 G36 item 14). Expose the validator as `export function validateSetting(key: string, value: JsonValue): Promise<void>` from `routes/admin.ts` (rejects with `AppError.invalidRequest`; async because `productionConfig.validate` shells out to git) so T47 reuses it for deployment values.

## Interfaces you consume
- `settings.{get, value, set}`, `audit.record` (T03); `requireOrgAdmin`, `defineRoute` (T08, T12; 09 §5.9, §10 G36 item 1).
- `jobs.enqueue` for `identity_sync {scope:"all"}` (handler T27).
- T47's `GET /v1/platform/otel-sources` and `POST /v1/platform/otel-sources/{service_name}/onboard` for the `/admin/otel` page (09 §10 G36 item 12).
- `ExclusionMatcher` from `@gitai/core` `exclusion` (T16, 09 §10 G5) to validate exclusion patterns.
- `normalizeRepoUrl` and `urlKey` from `@gitai/compat` (T06).
- `productionConfig.validate` (T38) and `seatCosts.validate` (T39), both in `@gitai/core`.
- `/v1/coverage` and `/v1/clients?group_by=os` (T31, 09 §10 F6) for `/admin/coverage`.
- Web: `apiGet`, `apiSend`, `useSession`, `AuthGate` with `requireAdmin` (T13); `CoverageBadge` from T37 once merged (until then render the coverage number with its own simple badge).

## Steps
1. Write the e2e tests and Playwright specs from "Tests to write"; run them and see them fail.
2. Implement the routes in `routes/admin.ts` with `defineRoute` (`errorShape: "api"`, zod schemas for bodies, queries and params) and Kysely, one `db.withOrg` transaction per mutation, audit row inside it. Before saving, call `productionConfig.validate` for production-provider config and `seatCosts.validate` for `seat_costs`; on `Err` return 400 `invalid_request` and write nothing (no audit row).
3. Settings: unknown keys → 404 `not_found`; `GET` returns the default when no row exists.
4. Identity queue: `occurrences` = count of `repo_commits` rows with that `author_email`. Resolving an email sets `person_emails.person_id`; resolving GitHub runs the `link_account` SQL from T27 step 2 with `source = 'manual'` (copy it; `manual` outranks every other source, so it always wins and the result is `Linked`). Then enqueue `identity_sync {scope:"all"}`.
5. Team parent: in one transaction lock the `teams` rows, walk `parent_team_id` upward from the proposed parent (recursive CTE); if it reaches the team itself → 409. Else `UPDATE teams SET parent_team_id = $p, parent_source = 'admin', updated_at = now()`, audit row `team.parent_set` with `{old, new}`. `null` clears the parent and still sets `parent_source = 'admin'` (so the sync doesn't re-add it). T10 creates the `teams.parent_source` column (09 §10 G13) and its sync skips rows with `parent_source = 'admin'`.
6. OTel onboarding: no route here. The onboarding API (content-attribute check, `otel_sources` upsert, `otel_quarantine_replay`, collector snippet) is T47's platform route (09 §10 G36 item 12); the `/admin/otel` page calls it.
7. Pages (React, CSS Modules, `apiGet`/`apiSend`, every page wrapped in `<AuthGate requireAdmin>` so non-admins see "You need administrator access" and no admin content):
   - `/admin`: cards linking to each section, plus the current values of `per_person_views` and `min_team_size`.
   - `/admin/settings`: a form per key with type-appropriate inputs; the `per_person_views` toggle uses the confirmation dialog in Context (built in the page; `window.confirm` is not used); `leaver_processing_days` is a "Never" option or a number from 1 to 60, with help text saying people deactivated in Entra have their credentials revoked by leaver processing that many days later (RET-012); `min_team_size` is a number input (integer ≥ 1) whose help text says teams smaller than it are merged into their parent team; saving a value lower than the current one opens a confirmation dialog stating that smaller teams become visible on their own (PRV-009, 09 §10 G30); `seat_costs` is an editable table (product, monthly price, currency, licence group id); `prompt_exclusion_patterns` is an editable list with a "Preview matches" button that calls `POST /v1/admin/prompt-exclusion/preview` and shows, under each pattern, the repos it matches (marked "via fork alias" where `via_alias`); a pattern with no matches shows a warning, and saving it asks for confirmation (ADM-010 AC2).
   - `/admin/identity`: two tables (emails, GitHub logins) with a person search box (`GET /v1/admin/people?q=`) and a "Link" button.
   - `/admin/agents`: table with enable/disable and an add form (agent may be `automation`); shows `source`.
   - `/admin/teams`: the team tree (from `GET /v1/teams`) with a parent select per team and a "Clear" button.
   - `/admin/repos`: repo aliases table and add form; production config table (org default plus per-repo overrides) with a provider select and params fields.
   - `/admin/otel`: sources table from `GET /v1/platform/otel-sources`; "Onboard" opens a form with allow-list fields per signal (prefilled with Claude Code's allow-list as a starting point), person attribute and cost source, and posts to `POST /v1/platform/otel-sources/{service_name}/onboard` (T47, 09 §10 G36 item 12); after submit, show the collector snippet with T13's `CopyButton`. Those routes need a platform superuser or operator, so for other admins the page says that OTel sources are managed by platform administrators.
   - `/admin/audit`: filterable (actor, action, time range), paginated table, newest first.
   - `/admin/coverage`: tables from `/v1/coverage` (org, team, repo scopes) with coverage badges, and `/v1/clients?group_by=os` and `?group_by=version` (installs, active in 7 days, stale, notes stale).
8. Run the tests until they pass.

## Rules and edge cases
- Every admin route returns 403 `forbidden` for members and managers, 401 `unauthenticated` without a session.
- Never show transcript content on admin pages.
- Disabling an `upstream` or `github` agent identity never deletes it (re-seeding would recreate it).
- Changing `min_team_size` or `per_person_views` takes effect in Cube within 30 s (T35 reads settings per request).
- Audit `details` never contain secrets or prompt text.

## Tests to write
| Test | Covers | Input | Expected |
|---|---|---|---|
| `test_T40_exclusion_preview` | ADM-010 | repos `acme/alpha`, `acme/secret-x`; alias `https://github.com/bob/secret-x` → `acme/secret-x`; preview `["*/acme/secret*", "*/nomatch/*"]` | first pattern lists `acme/secret-x` (`via_alias` false) and nothing else (the alias URL `bob/secret-x` doesn't match `acme/secret*`); second pattern lists no repos; no `audit_log` row, settings unchanged |
| `test_T40_member_forbidden` | ADM-001 | member and manager call each admin route; no session | 403 for all; 401 without a session |
| `test_T40_settings_roundtrip` | ADM-002, RET-001 | PUT `min_team_size` = 7; PUT `retention_days.transcripts` = 180 | GET returns 7 and 180; one `audit_log` row each with `{old, new}` |
| `test_T40_settings_default_and_unknown` | ADM-002 | GET `low_coverage_threshold` never set; GET and PUT `foo` | 0.8; 404 `not_found` |
| `test_T40_settings_invalid` | ADM-002, RET-012 | PUT `min_team_size` = "seven"; PUT `retention_days.transcripts` = 0; PUT `leaver_processing_days` = 0, 61 and 2.5 | 400 `invalid_request`, values unchanged |
| `test_T40_per_person_toggle_audited` | PRV-002 | admin PUT `per_person_views` = true; manager PUT the same; platform analyst PUT the same | 200 and audit row `settings.per_person_views`; 403 and value unchanged; 403 |
| `test_T40_exclusion_patterns` | ADM-010 | PUT two patterns | GET returns both; audit row |
| `test_T40_agent_identity_manual` | ADM-003 | POST `{login, "my-bot[bot]", "my-bot"}`, then a landed untracked commit by `my-bot[bot]` is swept (T24) | commit class `bot` |
| `test_T40_agent_identity_seeded` | ADM-003 | fresh deployment, GET list | contains `copilot-swe-agent[bot]`, `claude[bot]`, and Dependabot, Renovate, `github-actions[bot]` with `agent = 'automation'` |
| `test_T40_disable_upstream_identity` | ADM-003 | DELETE a deployment-wide (upstream) row as an org admin | 200 `result: "disabled"`; row unchanged, an `org_disabled_agent_identities` row exists for the org, the identity no longer classes commits in this org but still does in another org; audit row |
| `test_T40_repo_alias` | ADM-004 | POST alias `https://github.com/someone/alpha-fork` → alpha; POST it again | events with that `repo_url` resolve to alpha; second POST 409 |
| `test_T40_team_parent` | ADM-014 | admin sets team Y's parent to X; then sets X's parent to Y; a member calls the route; then the directory sync runs | first 200 with audit row `team.parent_set`; second 409 `conflict`; member 403; after the sync Y's parent is still X (`parent_source = 'admin'`) |
| `test_T40_manual_role` | IDN-040 | admin sets dave (an Entra member) to `manager`; the directory sync runs; admin clears it with `{"role": null}`; the sync runs again | `manager` survives the first sync with `role_source = manual` and an audit row; after clearing and the second sync dave's role follows Entra again |
| `test_T40_team_managers` | IDN-041 | admin adds dave as a manager of team Y; lists Y's managers; the sync runs; admin deletes an `entra` manager row; a member calls POST | dave listed with `source = manual` and kept after the sync; deleting the `entra` row → 409; member 403 |
| `test_T40_identity_resolve_email` | ADM-005 | queue has `old@personal.example` | listed; after resolve, `person_emails.person_id` set, the email leaves the queue, audit row, an `identity_sync` job queued |
| `test_T40_people_search` | ADM-006 | people alice and alfred in Acme, and albert only in Globex; `q=al`, `q=alice@` as an Acme admin | alice and alfred (not albert); only alice |
| `test_T40_production_config_validation` | ADM-007 | PUT `release_tag` without `tag_pattern`; PUT provider `foo`; PUT `release_tag` `v*` for `acme/alpha` | 400; 400; 200 and GET shows the override |
| `test_T40_audit_log` | ADM-012 | 3 admin actions; filter by action | newest first; only matching rows |
| `min-team-size.spec.ts` (Playwright) | PRV-009 | admin sets `min_team_size` from 5 to 3, then to 7 | lowering shows the confirmation dialog and saves only after confirming; raising saves without a dialog; `GET /v1/admin/settings/min_team_size` returns the saved value each time |
| `per-person-confirm.spec.ts` (Playwright) | PRV-002 | toggle the flag | dialog shows the D22 sentence; save disabled until `ENABLE` is typed |
| `admin-pages.spec.ts` (Playwright) | ADM-016, ADM-013 | admin opens each page; member opens each page | each renders with data (coverage page shows OS groups); member sees "You need administrator access" |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `task test:e2e -- -k T40` exits 0.
- [ ] `pnpm -C web lint`, `pnpm -C web typecheck` and `pnpm -C web exec playwright test tests/admin` exit 0.
- [ ] Every mutation writes exactly one `audit_log` row in the same transaction (checked in the tests above).
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, `task test`).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs and its Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
- Erasure requests and `/admin/erasure` (T41). Seat sync (T39). Coverage computation (T31). Raw replay (T15).
- Editing the collector config file automatically (it's deployed config).

## Hand-off notes
- Open question: whether adding or removing an agent identity re-evaluates already-classified commits (SPECS §19.4).
- If T13's navigation shows admin links to non-admins, report it (ADM-016 says the admin navigation is not rendered for members).

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- `validateSetting` is asynchronous (`Promise<void>`) in this edition because the `production_config` branch check calls `git check-ref-format` (see T38's notes); T47 must `await` it.
- The admin routes' unit tests (validation, `validateSetting` per key) go in `src/routes/admin.test.ts` (vitest `unit` project); the behavioural tests stay the Python e2e and Playwright cases in the table, as in the original. The original had no Rust integration test file for this task, so no `test/*.int.test.ts` is required.
- SQL in Steps 5 (`updated_at = now()`) is kept verbatim; 09 AGENTS rule "no SQL `now()` in logic" is satisfied by the `set_updated_at()` trigger overriding the column, so the clock rule is not violated. If the reviewer prefers, pass `stores.clock.now()` as a parameter instead.

# T47 — Platform admin: orgs, platform roles, settings layering, platform dashboard, `org_remap`

> Incorporates 09 §10 amendments: A1, A4, A6, G34, G35, G36, G37, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M7 |
| Wave | 12 |
| Size | L |
| Depends on | T10, T12, T13, T22, T30, T35, T36 |
| Blocks | I5 |
| Implements | ORG-001 (partly: org create and rename), ORG-009 (partly: grants and the platform routes), ORG-011 (partly: deployment defaults and locks), ORG-012, ORG-013, ADM-009 (partly: the onboarding routes, 09 §10 G36 item 12; the page is T40), OTL-014 (partly: the onboarding route; the replay job is T18) |
| Branch | `task/T47-platform-admin` |

**Goal:** the platform side of multiple orgs (D63): creating orgs, mapping GitHub installations and Entra groups to them, platform roles, deployment-wide settings with locks, the cross-org platform dashboard and health page, and the `org_remap` job that moves an installation's data to another org.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/api exec vitest run test/t47_platform.int.test.ts`, `pnpm --filter @gitai/worker exec vitest run test/t47_org_remap.int.test.ts`, `pnpm --filter @gitai/api exec vitest run test/t47_reencrypt.int.test.ts`, `task test:e2e -- -k T47` and `pnpm -C web test:e2e tests/T47` pass.

## Goal
A deployment can hold one org (all GitHub orgs together) or several isolated orgs. This task gives platform admins the tools to set that up and change it, and gives superusers and analysts a view across orgs.

## Read first
- SPECS.md §4.5 (ORG-001 to ORG-025), IDN-042, §18 (PRV-005), §19.
- 09 §10 G35 (OIDC providers, item 2) and G36 (items 5, 7, 12, 18).
- 09 §10 G34 (all items), G30, A4; 09 §4.1, §5.1, §6.2.
- 02 D63, D14, D22, D47.
- T10, T12, T35, T36, T40 "Interfaces you provide".

## Context
- Platform roles (G34 item 7): superuser (all), operator (setup and health, not platform roles, no org data), analyst (platform dashboard and read-only org data in its orgs). `PLATFORM_DATA_ACCESS=none` removes org data and the dashboard from every platform role; setup stays.
- Every platform route runs inside `db.withPlatform` (`@gitai/core`) and takes no org header. Every write goes to `audit_log` with `org_id` NULL and the target in `details`.
- Creating a second org needs `OTEL_AUTHENTICATOR=proxy` (409 `otel_proxy_required` otherwise).
- When an org is created, create its `job_schedules` rows (copy every org-level schedule of the default org, 09 §10 G36 item 5). A new org starts with no teams (09 §10 G36 item 7).

**Onboarding without directory sync (09 §10 G35, D64).** Add the OIDC provider routes and page (`/platform/providers`) and the org fields `directory_source`, `oidc_provider_id`, `email_code_enabled`, `email_code_for_admins` on `/platform/orgs` (09 §10 G35 item 2). Implements IDN-042 (partly: the registry routes).

**Owner answers of 2026-10-30 (09 §10 G37, D65).** Platform erasure routes and page `/platform/erasure`: `GET /v1/platform/erasure-requests?status=`, `POST /v1/platform/erasure-requests/{id}/approve`, `POST …/reject {reason?}`, and `POST /v1/platform/erasure {person_id, mode}` (superuser only; audit-logged). `/platform/providers` no longer lists hosts to add to the firewall.

## You own
- `server/packages/api/src/routes/platform.ts` (replace T08's stub; keep `routes` and `onStartup` exported)
- `server/packages/worker/src/jobs/org_remap.ts`, `server/packages/worker/src/jobs/platform_rollup.ts` (each exports `handler: JobHandler`)
- `server/packages/api/src/reencrypt.ts`: the `reencrypt-secrets` subcommand, run as `node server/packages/api/dist/main.js reencrypt-secrets` (one `commander` command-registration line in T08's `main.ts`, 09 §10 A4; 09 §5.0). In one transaction (`db.withPlatform`) it reads every `oidc_providers.client_secret_enc`, decrypts it with `crypto.open` (current key, then `SECRETS_ENCRYPTION_KEY_PREVIOUS`), re-encrypts it with `SECRETS_ENCRYPTION_KEY`, and writes one `audit_log` row (`org_id` NULL) with the count; idempotent (09 §10 G39 item 13). T43's runbook calls it. Test `reencrypt_secrets_rotates_and_is_idempotent`.
- `web/src/app/platform/**` (pages `/platform`, `/platform/orgs`, `/platform/settings`, `/platform/roles`, `/platform/health`, `/platform/providers`; replace T13's stubs)
- `tests/e2e/test_T47_platform.py`, `web/tests/T47-*.spec.ts`, `server/packages/api/test/t47_*.int.test.ts`, `server/packages/worker/test/t47_*.int.test.ts`

## Interfaces you provide
- Routes in 09 §10 G34 item 8, error shape 09 §4.1. Role checks: orgs, entra-groups, installations, settings, people home-org, OIDC providers (`/v1/platform/oidc-providers`, 09 §10 G35 item 2), agent identities and OTel sources (09 §10 G36 item 12) → superuser or operator; roles → superuser; overview → superuser or analyst with data access; health → any platform role.
- `PUT /v1/platform/settings/{key}` `{value, locked}`: validates `value` with the same validator T40 uses for org settings; `locked = true` makes T03's resolver ignore org rows for that key.
- `GET /v1/platform/overview?from&to` → `{orgs: [{org_id, slug, name, m01_pct_ai, m03_coverage, m31_seat_cost_usd, members, repos, last_ingest_at}]}` from Cube with the caller's org scope: M01, M03 and M31 from 07, plus operational counts labelled as such on the page, filtered to the caller's scope even when served from the cache (09 §10 G36 item 18); links drill into `/o/{slug}/` (allowed by T12's `org_access` for superusers and analysts).
- Platform agent identities and OTel sources (09 §10 G36 item 12; superuser or operator): `GET/POST/DELETE /v1/platform/agent-identities` (deployment-wide rows), `GET /v1/platform/otel-sources` → `{"items": [{"service_name","status","first_seen_at","onboarded_at","replayed_at","allow_list","person_attribute","cost_source"}]}` and `POST /v1/platform/otel-sources/{service_name}/onboard` `{"allow_list":{…},"person_attribute","cost_source":"otel" or "gitai_token_usage"}` → the item plus `"collector_snippet": "<yaml>"`, audit `otel_source.onboard`. These replace T40's former admin routes: reject content attributes (T40 "Context", OTL-009), upsert the `otel_sources` row to `onboarded`, enqueue `otel_quarantine_replay {service_name}`, and return the YAML snippet the operator adds to `deploy/otel-collector/config.yaml` (a `routing` entry for the `service.name` and a `transform` keeping only allow-listed keys, in T18's format). T40's `/admin/otel` page calls them.
- Jobs (09 §6.2, §10 G36 item 5; T05 creates the stubs): `org_remap {installation_id, to_org}` (dedupe `remap:{installation_id}`) and `platform_rollup {}` (dedupe `platform_rollup`, deployment-level, hourly; caches the overview in Blob `cache` under `platform/overview.json`).

## Interfaces you consume
- T12 `policy.platformRole`, `policy.orgAccess` (`@gitai/core`); T10 directory sync (re-run per org after a group mapping changes: call `directory.syncOrg(org_id)` directly; there is no `directory_sync` job, 09 §10 B4 and G36 item 5); T30 `facts_sync`; T24 `attribution_fact`; T35 Cube with `org_ids`; T03 `settings`, `db.withPlatform`, `crypto`.

## Steps
1. Tests first (below).
2. Routes and validation.
3. `org_remap`: in one transaction (`db.withPlatform`), set `git_installations.org_id`, update `org_id` on the installation's repos and every table keyed by `repo_id` or `pr_id` (list them from 09 §3 and 04: `repos`, `repo_commits`, `pull_requests`, `pr_events`, `pr_reviews`, `pr_review_threads`, `pr_review_comments`, `check_runs`, `deployments`, `deployment_statuses`, `pushes`, `push_commits`, `pr_commits`, `pr_landed_commits`, `webhook_deliveries` for the installation, `repo_production_config`, `repo_aliases`, and any other table with a `repo_id` or `pr_id` column found in T04's migration); then, in ClickHouse, delete the repos' rows from tables that `facts_sync` and `attribution_fact` rebuild (`fact_landed_attribution`, `fact_pr*`, `fact_check_run`, `fact_push`, `fact_deployment`, `fact_line_birth`, `fact_line_death` and the Postgres copies) and re-queue those jobs for the repos; for tables that come only from CLI uploads and can't be rebuilt from Postgres (`gitai_events_raw`, `fact_committed`, `fact_checkpoint`), copy the rows with `INSERT INTO t SELECT … (with `org_id` replaced by `<to_org>`) FROM t WHERE org_id = <from_org> AND repo_id IN (…)`, then delete the old rows (`DELETE FROM t WHERE org_id = <from_org> AND repo_id IN (…)`, lightweight delete), because `org_id` is in their sort key and can't be updated in place (09 §10 G39 item 14); a re-run finds nothing left under `<from_org>`. Notes, transcripts, OTel, cost and people don't move.
4. Pages: org list with installations and Entra groups; settings table (deployment value, lock toggle, how many orgs override it); roles (grants with scope); health; overview with drill-down.
5. Run the Definition of done.

## Rules and edge cases
- A superuser can't remove the last remaining superuser grant of any source (409), so a deployment always keeps one. Grants with `source = entra` or `env` can't be removed through the API at all (409): change the Entra group or `PLATFORM_SUPERUSER_EMAILS` instead. Manual grants can be removed while another superuser remains. In a deployment without Entra, the `env` grants are the floor.
- An org can't be deleted in the MVP (rename only).
- Locking a key doesn't delete org rows; unlocking makes them effective again.
- Remapping to the same org is a no-op `Done`.

## Tests to write
| Test | Command | Expected |
|---|---|---|
| `test_T47_create_org` (ORG-001) | e2e | 201 with slug; schedules created and no teams; 409 when not in proxy mode |
| `test_T47_role_checks` (ORG-009) | e2e | operator 403 on roles and overview; analyst 403 on setup; member 403 everywhere |
| `test_T47_settings_lock` (ORG-011) | e2e | locked key: org PUT 409, effective value = deployment value |
| `test_T47_overview_scope` (ORG-012) | e2e | superuser sees all orgs; analyst limited to Acme sees Acme only; `PLATFORM_DATA_ACCESS=none` → 403 |
| `org_remap_moves_repo_rows` (ORG-013) | `pnpm --filter @gitai/worker exec vitest run test/t47_org_remap.int.test.ts` | repo-scoped Postgres rows moved; ClickHouse rows rebuilt under the new org; run twice → no change |
| `platform_writes_audited` | `pnpm --filter @gitai/api exec vitest run test/t47_platform.int.test.ts` | every write route writes one `audit_log` row with `org_id` NULL |
| `test_T47_oidc_provider_secret` (IDN-042) | e2e | an operator adds a provider with a client secret; GET lists it without the secret; the stored `client_secret_enc` is not the plain text; an analyst gets 403 |
| `test_T47_last_superuser` | e2e | removing the only superuser grant → 409; removing an `env` grant → 409; removing a manual grant while an `env` grant exists → 200 |
| `test_T47_otel_onboard` (ADM-009, OTL-014) | e2e | onboarding `codex-cli` through `POST /v1/platform/otel-sources/codex-cli/onboard` gives status `onboarded`, a queued `otel_quarantine_replay` and a snippet containing `codex-cli`; an allow-list containing `prompt` gives 400; an org admin without a platform role gets 403 |
| `T47-platform.spec.ts` | Playwright | the pages render for a superuser; `/platform` is absent from the header for members |

## Definition of done
- [ ] All tests above exist and pass.
- [ ] `pnpm --filter @gitai/api exec vitest run test/t47_platform.int.test.ts test/t47_reencrypt.int.test.ts` and `pnpm --filter @gitai/worker exec vitest run test/t47_org_remap.int.test.ts` exit 0.
- [ ] `task test:e2e -- -k T47` and `pnpm -C web test:e2e tests/T47` pass.
- [ ] 09 §9 checks pass.
- [ ] Hand-off notes filled in; PR description lists the Implements IDs and the PR's Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
- Org-level admin pages (T40). Directory sync logic (T10). Deleting orgs.

## Hand-off notes
- List every table `org_remap` updates, for the integrator's check in I5.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- The `reencrypt_secrets_rotates_and_is_idempotent` test is named in "You own" but not in the tests table; it lives in `server/packages/api/test/t47_reencrypt.int.test.ts`. The old Rust text did not name its test file, so that file name is a suggested default.

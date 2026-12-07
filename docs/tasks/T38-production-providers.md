# T38 — Production providers `release_tag`, `branch`, `api` and config

> Incorporates 09 §10 amendments: A8, B2, D6, E4, G23, G34, G39, G49, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M7 |
| Wave | 9 |
| Size | S |
| Depends on | T29 |
| Blocks | T35, T40 |
| Implements | PRD-001 (config resolution for the new providers), PRD-002, PRD-004, PRD-005, PRD-006, PRD-007, PRD-008 (for `release_tag`, `branch`, `api`), PRD-011 (status view half), ADM-007 (validation half) |
| Branch | `task/T38-production-providers` |

**Goal:** Three more ways to signal "this SHA is in production" (a release tag matching a pattern, a push to a production branch, a CD pipeline calling `POST /v1/deployments`), the config validator T40 uses, and the Postgres view that tells dashboards whether a repo's production signal is configured.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/worker exec vitest run src/production.test.ts`, `task test:integration` (including `packages/api/test/deployments.int.test.ts`) and `task test:e2e -- -k T38` pass.

## Goal
The organisation may not use GitHub deployment events to mark production (D33). This task adds the three other ways a repo can signal "this SHA is in production": a release tag matching a pattern, a push to a production branch, or a CD pipeline calling our API. It also provides the config validation used by the admin API (T40), and the "configured or not" status that dashboards use to show "not configured" instead of zero. The provider choice itself is validated at the M7 gate; this task builds all of them so any can be switched on by config.

## Read first
- SPECS.md §14 (PRD-001 to PRD-012), §19 ADM-007.
- `docs/03-architecture.md` §3.3 "Production lines" and the provider table.
- `docs/04-data-model.md` §1.4 (`deployments`, `repo_production_config`, `pushes`).
- `docs/09-build-contracts.md` §4.1, §4.2 (`POST /v1/deployments` in `routes/deployments.ts`; `GET/PUT /v1/admin/production-config` is T40's), §5.2 (`Principal` kind `service` and its scopes), §6.2 (`production_mark`), §9, §10 (A8, B2, D6, E4).
- `docs/tasks/T29-production-marking.md` "Interfaces you provide".
- `docs/02-decisions.md` D33.

## Context
- `repo_production_config(org_id, repo_id NULL, provider, params)`; `repo_id NULL` is the org default; a repo row overrides it. No row at all → `github_deployments`. T29's `effectiveProvider(tx, org, repo_id)` (called inside `db.withOrg`) returns `(provider, params)` with these rules.
- `params` by provider:

  | Provider | `params` | Trigger |
  |---|---|---|
  | `github_deployments` | `{}` | T29 |
  | `release_tag` | `{"tag_pattern": "v*"}` (glob, `*` and `?` only) | a push creating `refs/tags/<name>` that matches |
  | `branch` | `{"branch": "release"}` | any push to `refs/heads/<branch>` |
  | `api` | `{}` | `POST /v1/deployments` |

- Every trigger inserts a `deployments` row with `provider`, `external_id`, `sha`, `ref`, `environment` (`"production"` unless the API caller says otherwise), `is_production` (API: `environment` ∈ the `production_environments` setting, case-insensitive; tag and branch: true), `created_at` = event time, `succeeded_at` = event time. It enqueues `production_mark {repo_id, deployment_id}` (dedupe `prod:{deployment_id}`) only when `is_production` is true and the repo's effective provider equals the deployment's provider (PRD-002). T29's job does the marking and checks the provider again.
- `deployments` has `UNIQUE (org_id, provider, external_id)`, which makes every trigger idempotent:
  - `release_tag`: `external_id` = the tag name.
  - `branch`: `external_id` = the `pushes.id`.
  - `api`: `external_id` = the caller-supplied `id` if given, else `"<sha>:<environment>:<at>"`.
- "Configured" status (PRD-011, SPECS §14.4): a repo is configured when at least one deployment with `is_production` and `succeeded_at IS NOT NULL` exists from its effective provider. Until then its production metrics show "not configured", never zero.
- 09 §10 D6: T25's `push_record` calls `production.onPush(stores, org, repo_id, push_id)` (from `@gitai/worker`) for every recorded push; T05 creates `production.ts` as a no-op placeholder with exactly the signature below (09 §10 D6 wording differs; T05's signature is the one in force); this task replaces the placeholder's body and adds `productionConfig.validate` in `@gitai/core` (09 §10 G9).

## You own
- `server/packages/worker/src/production.ts` (replace T05's placeholder; keep the signature) and `server/packages/worker/src/production.test.ts`
- `server/packages/core/src/production-config.ts` and `production-config.test.ts`, plus the registration line `export * as productionConfig from "./production-config.js";` in `core/src/index.ts` (09 §10 A4, G9)
- `server/packages/api/src/routes/deployments.ts` (replace T08 stub)
- `server/migrations/postgres/3801_production_status_view.sql`
- `server/packages/api/test/deployments.int.test.ts`
- `tests/e2e/test_T38_providers.py`, fixtures `tests/fixtures/github/push/t38_*.json` (add-only)

## Interfaces you provide
- `POST /v1/deployments`. Auth: a `service` principal (`Principal.kind === "service"`) with scope `deployments:write` (09 §10 B2). No credentials → `401 unauthenticated`; a personal key, a user token or a service key without the scope → `403 forbidden`. Body:
  ```json
  {"repo": "acme/alpha", "sha": "<40 hex>", "environment": "production", "at": "2026-11-02T10:00:00Z", "id": "optional caller id"}
  ```
  `repo` may be `owner/name` or a URL; resolve through `repos.url_key` (via `normalizeRepoUrl` and `urlKey` from `@gitai/compat`) or `repo_aliases.url_key`. Responses: `201 {"deployment_id": "<uuid>", "status": "accepted", "marking": true|false}` (`marking` = whether `production_mark` was enqueued); a repeat call with the same `external_id` → `200` with the same `deployment_id`; unknown repo → `404 not_found`; bad SHA (not 40 hex) or bad timestamp → `400 invalid_request`.
- In `production` (`@gitai/worker`, file `production.ts`; signature fixed by the T05 placeholder, 09 §10 D6, G9):
  ```ts
  /** Loads the `pushes` row `push_id`; creates a release_tag or branch deployment if the repo's config matches,
   *  enqueues production_mark, returns the deployment id. Resolves null when the push is not a production signal. Throws AppError. */
  export function onPush(stores: Stores, org: Uuid, repo_id: Uuid, push_id: Uuid): Promise<Uuid | null>;
  ```
- In `productionConfig` (`@gitai/core`, so the api can call it without depending on the worker package, 09 §10 G9):
  ```ts
  export function validate(provider: string, params: JsonValue): Promise<void>;   // rejects with AppError.invalidRequest naming the field; async because of the git call below
  ```
  `productionConfig.validate` (used by T40's `PUT /v1/admin/production-config`): provider is one of the four values; `release_tag` needs a non-empty `tag_pattern` of at most 100 characters containing only `[A-Za-z0-9._/*?-]`; `branch` needs a non-empty `branch` that passes `git check-ref-format --branch`; `github_deployments` and `api` need `{}`. Failures throw `AppError.invalidRequest` naming the field. The `branch` check runs `git check-ref-format --branch` through `node:child_process` `execFile` with an argument array (never a shell string; 09 §10.8 TS9); the function therefore returns a Promise: `validate(provider, params): Promise<void>` (see the TypeScript notes).
- Postgres view (migration `3801`, read by T35's `dict_repo_production`, 09 §10 E4):
  ```sql
  CREATE OR REPLACE VIEW v_repo_production_status AS
  SELECT r.org_id, r.id AS repo_id,
         COALESCE(rc.provider, oc.provider, 'github_deployments') AS provider,
         EXISTS (SELECT 1 FROM deployments d
                 WHERE d.org_id = r.org_id AND d.repo_id = r.id AND d.is_production
                   AND d.succeeded_at IS NOT NULL
                   AND d.provider = COALESCE(rc.provider, oc.provider, 'github_deployments')) AS configured
  FROM repos r
  LEFT JOIN repo_production_config rc ON rc.org_id = r.org_id AND rc.repo_id = r.id
  LEFT JOIN repo_production_config oc ON oc.org_id = r.org_id AND oc.repo_id IS NULL;
  REVOKE ALL ON v_repo_production_status FROM gitai_app_rw;         -- owner rights bypass RLS; api and worker never read it (09 §10 G49)
  GRANT SELECT ON v_repo_production_status TO gitai_dict_reader;   -- read by the ClickHouse dictionary login (09 §10 G23)
  ```
  The view keeps the default `security_invoker = false` (no `WITH (security_invoker = true)`, unlike other `v_*` views): it runs with its owner's rights so the deployment-wide dictionary sees every org (09 §10 G49).

## Interfaces you consume
- `production_mark` job and `effective_provider` (T29).
- `pushes` rows written by T25's `record_push`: `ref`, `before_sha`, `after_sha`, `pushed_at`; T25 calls `onPush(stores, org, repo_id, push_id)` after the push row commits (09 §10 D6); this task reads the row itself.
- `cliPrincipal` and service-key resolution (T12), `jobs.enqueue` (T05), `settings.get(tx, org, "production_environments")` (T03).
- `normalizeRepoUrl` and `urlKey` from `@gitai/compat` (T06); `mirrors.ensureFresh` (T23) and `Mirror` from `@gitai/gitops` (T07) to peel annotated tags.

## Steps
1. Write the unit, integration and e2e tests from "Tests to write"; run them and see them fail.
2. Migration `3801`; run `task migrate`; check `SELECT * FROM v_repo_production_status` works on an empty database.
3. `production.onPush`:
   1. Open `db.withOrg(stores, org, async (tx) => …)` and do every step below inside it, because row-level security returns nothing outside it (09 §10 G34 item 11). Load `SELECT ref AS ref_name, before_sha, after_sha, pushed_at FROM pushes WHERE org_id = $org AND id = $push_id`; no row → `null`. `{ provider, params } = await effectiveProvider(tx, org, repo_id)`.
   2. `release_tag`: if `ref_name` starts with `refs/tags/`, `before_sha` is all zeros (tag created), `after_sha` is not all zeros, and the tag name matches `tag_pattern` (glob → `RegExp`: escape everything, then `*` → `.*`, `?` → `.`, anchor `^…$`, case-sensitive, no flags) → insert a deployment (`external_id` = tag name, `ref` = the full ref, `sha` = the commit: peel annotated tags with `git rev-parse <sha>^{commit}` in the mirror). Skip tag deletions.
   3. `branch`: if `ref_name == "refs/heads/" + params.branch` and `after_sha` is not all zeros → insert a deployment (`external_id` = `push_id`, `sha` = `after_sha`).
   4. Otherwise return `null`.
   5. Insert (Kysely, `onConflict(...).doNothing()` returning `id`, i.e. `INSERT … ON CONFLICT (org_id, provider, external_id) DO NOTHING RETURNING id`); on conflict select the existing id. Then enqueue `production_mark` (dedupe makes a repeat a no-op).
4. `routes/deployments.ts` (`defineRoute`, `errorShape: "api"`, zod body schema; `service` principal required): implement as in "Interfaces you provide". `succeeded_at = at`, `created_at = clock.now()`. Record the deployment for every valid call; enqueue `production_mark` only when `is_production` and the repo's effective provider is `api`.
5. `productionConfig.validate` with unit tests.
6. Run the tests until they pass.

## Rules and edge cases
- Tag pattern matching is case-sensitive.
- Lightweight and annotated tags: always peel to the commit SHA.
- A branch provider with force-pushes still marks the new tip; commits already marked keep their date (T29).
- `POST /v1/deployments` never accepts personal keys or user tokens.
- No provider marks commits for a repo whose effective provider is different (T29 checks again).

## Tests to write
| Test | Covers | Kind | Input | Expected |
|---|---|---|---|---|
| `glob_matches` | PRD-004 | unit (`src/production.test.ts`) | `v*` vs `v1.2.0`, `release-1`; `release-?.?` vs `release-1.2` | match, no match; match |
| `validate_config_rules` | ADM-007 | unit | valid and invalid params for each provider (8 cases) | resolves, or throws `AppError` (`invalid_request`) naming the field |
| `on_push_no_config_noop` | PRD-006 | unit (fake stores; a `vi.fn` stub for the git mirror) | repo with no `release_tag` or `branch` config, any push | `null`, no row |
| `post_deployment_created` | PRD-007 | integration (`server/packages/api/test/deployments.int.test.ts`) | repo configured `api`, valid key | 201, `deployments` row `provider='api'`, `is_production=true`, a queued `production_mark`, `marking: true` |
| `post_deployment_idempotent` | PRD-008 | integration | same call twice | second 200, same id, one row |
| `post_deployment_other_provider_recorded` | PRD-002 | integration | repo configured `release_tag` | 201, row recorded, `marking: false`, no `production_mark` job |
| `post_deployment_auth` | PRD-007 | integration | no key; key without `deployments:write`; personal key | 401; 403; 403 |
| `post_deployment_alias_repo` | PRD-007 | integration | `repo` given as a fork URL in `repo_aliases` | resolves to the org repo |
| `post_deployment_bad_input` | PRD-007 | integration | unknown repo; 39-hex SHA | 404; 400 |
| `test_T38_release_tag` | PRD-004 | e2e, `acme/alpha` with landed C1–C3 | admin sets `release_tag` `v*`; push tag `v1.0.0` at C2 (bare remote) and post `push/t38_tag_v1.json` | C1, C2 get `in_production_at`; tag `nightly-5` → no deployment |
| `test_T38_branch` | PRD-005 | e2e | config `branch: release`; push C3 to `release` | C1–C3 marked |
| `test_T38_api` | PRD-007, PRD-011 | e2e | config `api`; `POST /v1/deployments` for C3 | C1–C3 marked; `v_repo_production_status.configured = true` |
| `test_T38_not_configured` | PRD-011 | e2e | repo with no config and no deployments | `configured = false` |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `task migrate` applies `3801` on a fresh database.
- [ ] `pnpm --filter @gitai/worker exec vitest run src/production.test.ts` exits 0.
- [ ] `task test:integration` exits 0 (it runs `server/packages/api/test/deployments.int.test.ts`).
- [ ] `task test:e2e -- -k T38` exits 0.
- [ ] `curl -X POST https://gitai.localtest.me/v1/deployments -H "x-api-key: $KEY" -d '{…}'` with a valid service key returns 201, and repeating it returns 200 with the same `deployment_id`.
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, `task test`).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs and its Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
- The admin UI and `GET/PUT /v1/admin/production-config` (T40, which calls `productionConfig.validate`).
- Showing "not configured" in Cube and dashboards (T35 reads your view through `dict_repo_production`; T37 renders it).
- The marking itself and `commits_released`/`ai_lines_released` (T29).

## Hand-off notes
- The `on_push` signature is fixed by 09 §10 G9 (T05's placeholder declares it; T25 calls it).
- Decided (owner, 2026-10-29, D58): the org default stays `github_deployments` with per-repo overrides set during pilot onboarding; "configured" means at least one successful production deployment from the effective provider; the `POST /v1/deployments` shape above is confirmed.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- Module naming: 09 §10 G9 names `gitai_core::production_config`. In TypeScript this task creates `core/src/production-config.ts` (kebab-case, since 09 §2 reserves snake_case file names for route modules, job kinds and ingest modules) exported as the namespace `productionConfig`. If the owner prefers a snake_case file or a flat `validateProductionConfig` export, say so; callers (T40, T47) only need the `validate` function.
- `validate` is `Promise<void>`, not synchronous like the Rust original, because `git check-ref-format --branch` is a child process (09 §10.8 TS8: nothing blocking on the event loop; TS9: argument arrays only). If the owner prefers a pure synchronous check, the default is to reimplement git's refname rules in TypeScript, which risks drifting from git; the suggested default is the async `git` call. T40 and T47 must `await` it.
- `production.onPush` is exported from `@gitai/worker` as the namespace `production` (09 §10.0 G9 row).

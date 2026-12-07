# T29 — Production marking, `github_deployments` provider

> Incorporates 09 §10 amendments: A1, A8, D7, E3, G34, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M4 |
| Wave | 8 |
| Size | S |
| Depends on | T24, T25 |
| Blocks | T38 |
| Implements | PRD-009, PRD-010, PRD-001 (partly: provider resolution; the admin API is T40), PRD-002 (partly: the provider gate runs inside the job), PRD-003 (partly: T25 enqueues the job on a successful status) |
| Branch | `task/T29-production-marking` |

**Goal:** implement the generic `production_mark` job that sets `repo_commits.in_production_at` for every landed commit a successful production deployment released, plus the gate for the default provider `github_deployments`.

**Done when:** every box in "Definition of done" is ticked; in short: `task migrate` applies `2901`, `pnpm --filter @gitai/worker exec vitest run src/jobs/production_mark.test.ts` and `task test:e2e -- -k T29` exit 0.

## Goal
When code reaches production, mark which landed commits were released and when. This feeds lead time to production (07 M27), change-failure rate (M28) and `public_v1_sessions.total_production_lines`. This task implements the generic `production_mark` job, which works for any provider's deployment row, and the gating for the default provider `github_deployments` (a successful GitHub `deployment_status` in a production environment). T38 adds the other providers and reuses this job.

## Read first
- SPECS.md §14: PRD-001, PRD-002, PRD-003, PRD-009, PRD-010.
- 09 §5.5 (`Mirror.revListNew`), §5.9 (job handler pattern), §6.2 (`production_mark`), §5.1 (`settings.get`), §3.3, §9, §10 A8 (`IF NOT EXISTS`), §10 E3.
- 03 §3.3 "Production lines (D33…)" and the provider table.
- 04 §1.4 (`deployments`, `deployment_statuses`, `repo_production_config`, `repo_commits.in_production_at`), §3.2b (`fact_deployment`).
- 02 D33. 07 M27, M28.

## Context
- Provider config: `repo_production_config(org_id, repo_id NULL, provider, params)`. The row with `repo_id = <repo>` wins; else the org default row (`repo_id IS NULL`); else the implicit default `github_deployments`.
- `production_environments` setting (default `["production","prod"]`), compared case-insensitively with `deployments.environment`.
- A commit is "in production" from the first successful production deployment whose SHA has it as an ancestor (or equal). Once set, `repo_commits.in_production_at` never changes.
- `fact_deployment` (ClickHouse, copied by T30) has `commits_released` and `ai_lines_released`. Postgres `deployments` doesn't have these columns, so this task adds them (migration `2901`) and fills them. T30 copies them (09 §10 E3).
- T25 enqueues `production_mark {repo_id, deployment_id}` when a `deployment_status` with state `success` arrives, without checking the provider. T38 enqueues the same job for its providers after inserting a `deployments` row with `succeeded_at` set. This job is where the "only the configured provider marks production" rule (PRD-002) is enforced.
- Mirrors: get the mirror only through `ensureFresh(ctx, repo_id, need_sha, max_age_ms)` from `@gitai/worker` `mirrors` (T23, 09 §10 D7). It throws an `AppError` of kind `not_found` when the SHA is still missing after a fetch.

## You own
- `server/packages/worker/src/jobs/production_mark.ts` (replace T05 stub; export `handler` and `effectiveProvider`) and its unit test `server/packages/worker/src/jobs/production_mark.test.ts`
- `server/migrations/postgres/2901_deployment_release_counts.sql`
- `tests/e2e/test_T29_production.py`, fixtures `tests/fixtures/github/deployment_status/t29_*.json`, `tests/fixtures/github/deployment/t29_*.json` (add-only)

## Interfaces you provide
- Job `production_mark {repo_id, deployment_id}`, dedupe `prod:{deployment_id}`. Payload zod schema: `z.object({ repo_id: z.string().uuid(), deployment_id: z.string().uuid() })`; a parse failure returns `{ kind: "fail", reason }`.
- Migration `2901_deployment_release_counts.sql`:
  ```sql
  ALTER TABLE deployments ADD COLUMN IF NOT EXISTS commits_released int NULL,
                          ADD COLUMN IF NOT EXISTS ai_lines_released int NULL;
  ```
- Public function in the job file, reused by T38:
  `export async function effectiveProvider(tx: Tx, org: Uuid, repo_id: Uuid): Promise<{ provider: string; params: JsonValue }>`. The caller passes a transaction opened with `db.withOrg(stores, org, async (tx) => ...)`; outside it, row-level security returns no rows and the function would always fall back to `github_deployments` (09 §10 G34 item 11). The `production_mark` job already runs inside `db.withOrg(ctx.stores, ctx.job.org_id, ...)` (T05).

## Interfaces you consume
- `deployments`, `deployment_statuses`, `repo_commits`, `repo_production_config`, `settings` (`production_environments`).
- `Mirror.revListNew(after, exclude_tips)` (09 §5.5), `ensureFresh` from `@gitai/worker` `mirrors` (T23).
- ClickHouse `gitai.fact_landed_attribution` (T24) for AI line counts.

## Steps
1. Write the vitest tests and the e2e test from "Tests to write" first; run them and confirm they fail against the stub.
2. Add migration `2901` exactly as in "Interfaces you provide". Run `task migrate` and confirm `\d deployments` shows the two columns.
3. Implement `effectiveProvider` with one query (Kysely `sql` template):
   ```sql
   SELECT provider, params FROM repo_production_config
   WHERE org_id = $1 AND (repo_id = $2 OR repo_id IS NULL)
   ORDER BY repo_id NULLS LAST LIMIT 1;
   ```
   No row → `{ provider: "github_deployments", params: {} }`.
4. Job `production_mark`:
   1. Load the deployment by `id`. Missing → `{ kind: "retry", after_ms: 30_000, reason: "deployment not found" }`; when `ctx.attempt >= 5`, `{ kind: "fail", reason: "deployment not found" }`.
   2. Gate:
      - `deployments.provider !== (await effectiveProvider(...)).provider` → `{ kind: "done" }` (log `provider not active for repo`).
      - For `github_deployments` only: recompute `is_production = lower(environment) IN (lower(each production_environments))` and update the row if it differs. If `false` → `{ kind: "done" }`.
      - If `succeeded_at IS NULL`: look up the latest `deployment_statuses` row with `state = 'success'` for this deployment; if found, set `succeeded_at` to that status's `created_at`; if not → `{ kind: "done" }` (not successful yet).
   3. Find the previous successful production deployment for the same repo and environment: `SELECT sha FROM deployments WHERE org_id=$1 AND repo_id=$2 AND environment=$3 AND is_production AND succeeded_at < $4 AND id <> $5 ORDER BY succeeded_at DESC LIMIT 1`.
   4. Get the mirror: `ensureFresh(ctx, repo_id, sha, 600_000)`. An `AppError` of kind `not_found` → `{ kind: "retry", after_ms: 120_000, reason: "deployment sha not in mirror" }`; when `ctx.attempt >= 5`, `{ kind: "fail", reason: "deployment sha not in mirror" }`.
   5. `released = await mirror.revListNew(sha, [prev_sha])` (or `[]` if there is no previous deployment).
   6. In one transaction, chunking `released` at 5,000 SHAs per statement (a first deployment of an old repo may release 100,000 commits):
      ```sql
      UPDATE repo_commits SET in_production_at = $1
      WHERE org_id = $2 AND repo_id = $3 AND commit_sha = ANY($4) AND landed AND in_production_at IS NULL
      RETURNING commit_sha;
      ```
      `newly_marked` = the returned SHAs.
   7. `ai_lines_new` = `SELECT sum(lines) FROM gitai.fact_landed_attribution FINAL WHERE org_id={org} AND repo_id={repo} AND origin_kind='ai' AND commit_sha IN (<newly_marked>)` (0 if none; run through `ch.exec` with query parameters; the sum arrives as a string, 09 §5.0, so convert with `toSafeInt` and add it in SQL, not with float arithmetic). Update `deployments`: `commits_released = COALESCE(commits_released, 0) + len(newly_marked)`, `ai_lines_released = COALESCE(ai_lines_released, 0) + ai_lines_new`, but only when `newly_marked` is non-empty or the columns are still `NULL`.
   8. Return `{ kind: "done" }`.
5. Log one `info` line per run through `ctx.log` (pino; the child logger already carries `org_id` and `job_id`) with `deployment_id`, `provider`, `commits_released`, `duration_ms`.

## Rules and edge cases
- Only commits with `landed = true` are marked. If any SHA in `released` has no `repo_commits` row yet (T24's landed scan hasn't caught up), mark what you can, then return `{ kind: "retry", after_ms: 600_000, reason: "landed scan behind" }` (at most 6 times, then `{ kind: "done" }`) so the rest get marked on a later run.
- A failed deployment status (`failure`, `error`) never marks commits.
- Re-running the job is a no-op: the `in_production_at IS NULL` guard means a re-run updates 0 rows, and the counts are only added to when rows were newly marked.
- Rollbacks (deploying an older SHA) mark nothing new; that's correct.
- If the setting `production_environments` changes later, existing marks stay.

## Tests to write
Unit and integration (`pnpm --filter @gitai/worker exec vitest run src/jobs/production_mark.test.ts`; the two `effective_provider_*` cases need Postgres and live in `server/packages/worker/test/production_mark.int.test.ts`, run with `pnpm --filter @gitai/worker exec vitest run test/production_mark.int.test.ts`). Case names are unchanged:
- `effective_provider_repo_overrides_org`, `effective_provider_default_github`.
- `environment_match_case_insensitive`: `"Production"` matches `["production","prod"]`; `"staging"` doesn't.

E2E (`tests/e2e/test_T29_production.py`), repo `acme/alpha` with 3 landed commits C1, C2, C3 on `main` (C1 has a git-ai note with 12 AI lines):
- `test_T29_first_deploy_marks_all`: post `deployment/t29_prod_c2.json` (env `production`, sha C2) and `deployment_status/t29_success.json` → C1, C2 have `in_production_at` = status time; C3 doesn't; `deployments.commits_released = 2`, `ai_lines_released = 12`.
- `test_T29_second_deploy_incremental`: deploy C3 → only C3 marked, `commits_released = 1`; C1 and C2 keep the first deployment's time.
- `test_T29_staging_ignored`: env `staging` → nothing marked.
- `test_T29_failure_ignored`: status `failure` → nothing marked.
- `test_T29_provider_not_active`: insert `repo_production_config(repo=alpha, provider='release_tag')` → a GitHub production deployment still creates a `deployments` row but marks nothing.
- `test_T29_idempotent`: re-enqueue → `in_production_at` values and both counts unchanged.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `task migrate` applies `2901` on a fresh database and again with no error (idempotent `IF NOT EXISTS`).
- [ ] `pnpm --filter @gitai/worker exec vitest run src/jobs/production_mark.test.ts test/production_mark.int.test.ts` exits 0.
- [ ] `task test:e2e -- -k T29` exits 0.
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, `task test`).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs; its Evidence block is the real, unedited output of the Definition-of-done commands run on a committed tree (never retyped).

## Out of scope
- Providers `release_tag`, `branch`, `api` and their config endpoints (T38, T40).
- Showing "not configured" in dashboards (T35, T37, T38's `v_repo_production_status`).
- Change-failure detection (computed in Cube, T35).

## Hand-off notes
- T30 copies `deployments.commits_released` and `ai_lines_released` into `fact_deployment` (09 §10 E3).
- T38 reuses `production_mark` unchanged: it inserts a `deployments` row with its provider, `is_production = true` and `succeeded_at` set, then enqueues the job.
- SPECS PRD-002's acceptance criterion says no `production_mark` job is queued for a non-configured provider. As built, T25 enqueues the job for every successful GitHub deployment status and this job exits early, so a job row exists but nothing is marked. Either T25 calls `effective_provider` before enqueueing, or the criterion should read "no commit is marked". Raise with the integrator.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- `ensureFresh` (T23): CONFIRMED against T23's converted file (2026-12-02): `ensureFresh(ctx: JobCtx, repo_id: Uuid, need_sha: string | null, max_age_ms: number): Promise<Mirror>`, throwing `AppError` of kind `not_found` when the SHA is still missing after a fetch.
- `fact_landed_attribution` sums are ClickHouse `UInt64` and arrive as strings (09 §5.0 Integers); handled as stated in step 4.7.

# T26 — 18-month GitHub backfill

> Incorporates 09 §10 amendments: A2, A8, D4, G34, G39, G53, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M4 |
| Wave | 6 |
| Size | M |
| Depends on | T23, T25 |
| Blocks | none (checked by integration checkpoint I3, `test_I3_backfill_equals_webhooks`) |
| Implements | GH-025, GH-026, GH-027 (partly: backfill rate budget), GH-024 (partly: uses the shared functions), MET-046 |
| Branch | `task/T26-github-backfill` |

**Goal:** Import up to 18 months of GitHub history per repo through T25's normalization functions, so backfilled rows equal webhook rows, surviving rate limits and restarts.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` and `task test:e2e -- -k T26` exit 0, and a second backfill for the same `since` makes zero API calls.

## Goal
When the App is installed, the server imports up to 18 months of GitHub history per repo (PRs, PR commits, PR timeline events, reviews, review comments, review threads, check runs and deployments) so delivery metrics have a pre-AI baseline (D45, 07 §3 Q3). The same job, with a 2-day window, runs daily as a catch-up for missed webhooks. Rows written by the backfill are identical to rows written from webhooks, because both go through T25's normalization functions. The job survives rate limits and restarts without redoing finished work.

## Read first
- SPECS.md §10 (GH-024 to GH-027), §16 (MET-046)
- 02 D30, D45; 07 §3 (Q3 baseline)
- 09 §5.0, §5.7, §5.8, §5.9, §6.1, §6.2 (`github_backfill {repo_id, since}`), §10 A2, A8, D4, G53, TS1 to TS9
- T25 task file (field mappings and the normalization functions you call), T22 task file (`getPage`, `GhPage`)
- 04 §1.4

## Context
- Trigger: T23 enqueues `github_backfill` `{repo_id, since}` (`since` an ISO-8601 UTC string): on first sync `since = now − github_backfill_days` (default 540 days), on later daily runs `since = now − 2 days`. Priority −10 (runs after live work). Dedupe key `backfill:{repo_id}`.
- Pushes cannot be backfilled (GitHub has no push history API beyond a 90-day events feed). `pushes` and `fact_push` start at installation; say so in hand-off.
- `synchronize` events cannot be reconstructed. `pr_events` from the backfill contain only the timeline actions listed in step 4.
- Do **not** enqueue `reconcile_*`, `pr_snapshot` or `pr_final` for backfilled PRs: history before rollout has no notes, so reconciliation would be wasted work. Do enqueue `comment_attribution` `{comment_id}` (cheap; makes M24 work on history) and `production_mark` for successful production deployments (useful for lead-time baselines). Nothing else.
- Rate budget: an installation gets 5,000+ requests per hour. Keep at least 500 in reserve for live jobs: when a response's `rate_remaining < 500`, save progress and return `retry` at `rate_reset`.
- Resumability: progress is stored per repo and `since` in a new table (migration `2601`), so a retried job continues where it stopped.
- The job may run for a long time: it declares a 30-minute timeout (T05 allows up to 35; see "TypeScript notes and open questions"); when the remaining budget for this run is under 2 minutes, save progress and return `{ kind: "retry", after_ms: 1000, reason }` to continue in a new run.

## You own
- `server/packages/worker/src/jobs/github_backfill.ts` (replace the T05 stub; keep `export const handler: JobHandler`)
- `server/migrations/postgres/2601_backfill_progress.sql`
- `server/packages/worker/test/backfill.int.test.ts`, `tests/e2e/test_T26_*.py`, `tests/mock-github/routes/t26_*.json`

## Interfaces you provide
Job `github_backfill {repo_id, since}` only, and this table:
```sql
CREATE TABLE IF NOT EXISTS backfill_progress (
  org_id uuid NOT NULL, repo_id uuid NOT NULL REFERENCES repos(id) ON DELETE CASCADE,
  since timestamptz NOT NULL,
  stage text NOT NULL CHECK (stage IN ('pulls','deployments','done')),
  next_url text NULL,              -- next page URL of the current stage
  prs_done int NOT NULL DEFAULT 0,
  started_at timestamptz NOT NULL, finished_at timestamptz NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (org_id, repo_id, since));
CREATE INDEX IF NOT EXISTS backfill_progress_repo ON backfill_progress (repo_id);
DROP TRIGGER IF EXISTS backfill_progress_set_updated_at ON backfill_progress;
CREATE TRIGGER backfill_progress_set_updated_at BEFORE UPDATE ON backfill_progress
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
-- row-level security, as on every org-owned table (09 §10 G34 item 11, G39 item 5)
ALTER TABLE backfill_progress ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON backfill_progress;
CREATE POLICY org_isolation ON backfill_progress
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all')
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all');
```
The job runs inside `db.withOrg(ctx.stores, ctx.job.org_id, ...)` (T05), so every query above sees only its own org's rows.

## Interfaces you consume
- `GithubClient.get`, `getPage`, `paginate`, `graphql`, `installationToken`, `installationForRepo`, `GhError.intoOutcome` (T22). Page the PR list and the deployment list with `getPage` so you can save `next_url` and read `rate_remaining`.
- T25 (`normalize` from `@gitai/worker` `github`): `upsertPullRequest`, `upsertPrCommits`, `recordPrEvent`, `upsertReview`, `updateReviewTimestamps`, `upsertReviewComment`, `upsertReviewThread`, `upsertCheckRun`, `upsertDeployment`, `upsertDeploymentStatus`, `normalizeReviewState`.
- `jobs.enqueue` (T05) with the payloads and dedupe keys of 09 §6.2; a zod schema for the job payload.

## Steps
1. **Migration `2601_backfill_progress.sql`** (the SQL above).
2. **Write the tests** in "Tests to write" and watch them fail.
3. **Job start:** parse the payload (zod: `{repo_id, since}`); load the repo (`full_name`, installation via `installationForRepo`). Delete old incremental rows: `DELETE FROM backfill_progress WHERE org_id = $1 AND repo_id = $2 AND stage = 'done' AND finished_at < $now - interval '30 days' AND since > started_at - interval '7 days'`. Upsert `backfill_progress (org, repo, since, stage = 'pulls', started_at = now)` `ON CONFLICT DO NOTHING`; read it. If `stage = 'done'` → `{ kind: "done" }` (no API calls).
4. **Stage `pulls`.** URL: `next_url`, or `/repos/{full_name}/pulls?state=all&sort=updated&direction=desc&per_page=100`. For each page (`getPage`):
   1. For each PR in the page, in order: if `updated_at < since`, this and all later PRs are older: set stage `deployments`, `next_url = NULL`, and stop the stage.
   2. Per PR (API calls first, then one transaction for its writes):
      - Full object: `get("/repos/{full_name}/pulls/{number}")` (the list item lacks `additions`, `deletions`, `changed_files`, `merged`) → `upsertPullRequest`.
      - Commits: `paginate("/repos/{full_name}/pulls/{number}/commits")` → `upsertPrCommits`.
      - Reviews: `paginate("/repos/{full_name}/pulls/{number}/reviews")` → `upsertReview` for each non-pending review, then `updateReviewTimestamps`.
      - Review comments: `paginate("/repos/{full_name}/pulls/{number}/comments")` → `upsertReviewComment`; enqueue `comment_attribution` `{comment_id: id}` (dedupe `cattr:{id}`) for each returned id.
      - Threads (GraphQL, installation token):
        ```graphql
        query($owner: String!, $name: String!, $number: Int!, $cursor: String) {
          repository(owner: $owner, name: $name) {
            pullRequest(number: $number) {
              reviewThreads(first: 100, after: $cursor) {
                pageInfo { hasNextPage endCursor }
                nodes { id isResolved path line diffSide
                        resolvedBy { databaseId }
                        comments(first: 100) { nodes { databaseId createdAt } } }
              }
            }
          }
        }
        ```
        Map each node to `upsertReviewThread` with a synthetic thread object `{node_id: id, comments: [{id: databaseId, path, line, side: diffSide}]}`, `resolved = isResolved`, `resolved_by = resolvedBy.databaseId`, `resolved_at = NULL` (not available in GraphQL).
      - Timeline: `paginate("/repos/{full_name}/issues/{number}/timeline")`. Map `event` → `recordPrEvent(action, actor.id, payload_subset, created_at)`:
        | Timeline `event` | `pr_events.action` |
        |---|---|
        | (the PR's `created_at`) | `opened` (synthesized, actor = PR author) |
        | `ready_for_review` | `ready_for_review` (also set `ready_for_review_at`) |
        | `convert_to_draft` | `converted_to_draft` |
        | `review_requested` | `review_requested` |
        | `labeled` | `labeled` |
        | `closed` | `closed` |
        | `reopened` | `reopened` |
        | `merged` | skip (the `closed` event covers it, as webhooks send `closed` with `merged = true`) |
        | anything else | skip |
      - Check runs for the PR's final `head.sha` (and `merge_commit_sha` if merged): `getPage("/repos/{full_name}/commits/{sha}/check-runs")` in a loop over `next` → each item of `body.check_runs` → `upsertCheckRun`.
      - `UPDATE backfill_progress SET prs_done = prs_done + 1`.
   3. After the page, save `next_url = page.next` in `backfill_progress`. No next page → stage `deployments`.
5. **Stage `deployments`.** `getPage("/repos/{full_name}/deployments")` (newest first), looping over `next`. Stop when `created_at < since`. For each: `upsertDeployment`; statuses via `paginate("/repos/{full_name}/deployments/{id}/statuses")` → `upsertDeploymentStatus`. For a `success` status, set `succeeded_at` as T25 step 12 does; if `is_production`, enqueue `production_mark` `{repo_id, deployment_id}` (dedupe `prod:{deployment_id}`) (T29 ignores it when the repo's provider isn't `github_deployments`).
6. **Stage `done`:** set `stage = 'done'`, `finished_at = now`. Return `{ kind: "done" }`.
7. **Rate limits and errors.** After every API call: on `GhError` with `kind: "rate_limited"`, or when `rate_remaining < 500`, save progress and return `{ kind: "retry", after_ms: max(reset − now, 60000), reason }`. Any other `GhError` on a single PR: log it, skip that PR, continue, and count skipped PRs in the job's final log line. Errors on the list endpoints: `err.intoOutcome(now, ctx.attempt)`.

## Rules and edge cases
- Every write to the shared GitHub tables goes through T25's functions. Write no SQL for those tables here.
- The PR commits endpoint caps at 250 commits; reviews and comments are paginated fully.
- PRs from forks: `head_repo_full_name` is set by `upsertPullRequest`; check runs on fork heads may be invisible → skip silently.
- Never enqueue `reconcile_merge`, `reconcile_sync`, `pr_snapshot` or `pr_final`.
- Idempotent: running the same backfill twice changes nothing (the second run finds `stage = 'done'`); a forced re-run with the progress row deleted produces identical rows.
- Use `ctx.stores.clock.now()` for `now`.

## Tests to write
Integration tests (`server/packages/worker/test/backfill.int.test.ts`, integration Postgres; GitHub stubbed by an in-process `node:http` server on `127.0.0.1:0` that counts hits per path):
- `backfill_imports_prs_reviews_comments_threads_checks` (GH-025): 3 PRs on `acme/alpha` (one merged, one closed, one open; one with a resolved thread), the PR list split over 2 pages → expected row counts in `pull_requests`, `pr_commits`, `pr_reviews`, `pr_review_comments`, `pr_review_threads`, `check_runs`; `pr_events` contains `opened`, `closed` and `ready_for_review` where stubbed.
- `backfill_stops_at_since` (MET-046): PRs with `updated_at` older than `since` are not imported; a PR 17 months old is imported with `since` = now − 540 days, one 19 months old is not.
- `backfill_resumes_after_rate_limit` (GH-027): page 2 returns 403 with `x-ratelimit-remaining: 0` → job returns `retry` (status `queued`, not `failed`), `backfill_progress.next_url` = page 2 URL; the second run completes without requesting page 1 again (hit counts).
- `backfill_keeps_reserve` (GH-027): page 1 has `x-ratelimit-remaining: 400` → progress saved and `retry` after `x-ratelimit-reset`.
- `backfill_does_not_enqueue_reconcile`: after the run, no `reconcile_*`, `pr_snapshot` or `pr_final` jobs; `comment_attribution` jobs exist with numeric `comment_id`.
- `backfill_deployments_and_production`: a production deployment with a success status → `deployments.succeeded_at` set, `production_mark` enqueued.
- `backfill_second_run_no_calls`: run the same `since` again → `done` and zero stub hits.

E2E (`tests/e2e/test_T26_equivalence.py`):
- `test_T26_backfill_equals_webhooks` (GH-026): build 2 PRs on `acme/alpha` with the harness (real pushes, reviews and comments as fixtures with real SHAs) and replay them as webhooks. Dump `pull_requests`, `pr_commits`, `pr_reviews`, `pr_review_comments`, `pr_review_threads` (without `resolved_at`), `check_runs`, `deployments`, `deployment_statuses` and the set of `(action, occurred_at)` in `pr_events` (without `synchronize`), excluding ids and our own `created_at`/`updated_at`. Then truncate those tables, register mock routes serving the same objects, run `github_backfill` for the repo, dump again, and assert the two dumps are equal.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `task test:integration` exits 0 (it runs `server/packages/worker/test/backfill.int.test.ts`).
- [ ] `task test:e2e -- -k T26` exits 0.
- [ ] On a fresh install of the fixture org, `SELECT repo_id, stage FROM backfill_progress` shows `done` for all three repos within 2 minutes.
- [ ] Running `github_backfill` again for the same `since` makes zero API calls (mock hit counter unchanged).
- [ ] `task fmt` and `task lint` exit 0; 09 §9 checklist.
- [ ] Hand-off notes filled in; the PR's Evidence block is the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
Push history, line lifecycle backfill (Phase 2), reconciliation of historical PRs, identity linking (T27 runs separately; person ids resolve later through `github_accounts`).

## Hand-off notes
- `resolved_at` of backfilled threads is NULL (GitHub GraphQL doesn't expose it); time-to-resolve metrics must ignore NULLs.
- `pushes` and `fact_push` have no history before installation; force-push rate (07) starts at rollout.
- Record the API calls per PR observed in the tests (expected about 6–8) so I6 can size the first backfill for the largest repos.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- **RLS policy text.** The Rust-era task wrote the policy with `current_setting('app.org_id', true)::uuid`. 09 §10 G53 (also 09 §10.0 row G53) requires `NULLIF(current_setting('app.org_id', true), '')::uuid` because a pooled connection leaves an empty string, not unset, after a transaction; the migration above uses the G53 form. The rest of the SQL is unchanged.
- **Per-job timeout.** As in T23: 09 defines no per-handler timeout field. Suggested default: T05's registry accepts an optional `timeout_ms` on `JobHandler` (this job asks for 1,800,000); until then the runtime default applies and the "save progress and retry" rule bounds the work of each run.
- **Normalization transaction.** Each PR's writes use one `db.withOrg` transaction and `tx` is passed to the T25 functions, as 09 §5.8 requires.

# T25 — GitHub event normalization jobs (push, PR, review, comment, check, deployment)

> Incorporates 09 §10 amendments: A2, A4, A8, D4, D5, D6, G29, G34, G36, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M4 |
| Wave | 5 |
| Size | L |
| Depends on | T22 |
| Blocks | T26, T28, T29, T33 |
| Implements | REC-001, GH-015, GH-016, GH-017, GH-018, GH-019, GH-020, GH-021, GH-022, GH-023, GH-024, GH-031 (partly: actors stored as GitHub user ids), ATT-024 (partly: branch commits recorded before landing), PRD-006 (partly: calls the hook; T38 implements it), PRD-003 (partly: enqueues `production_mark` on a successful deployment status), FUN-001 (partly: enqueues `pr_snapshot` on opened, reopened and ready_for_review) |
| Branch | `task/T25-github-normalization` |

**Goal:** Turn every stored GitHub delivery into clean relational rows through shared normalization functions (reused by the backfill), and enqueue the right follow-up jobs.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` and `task test:e2e -- -k T25` exit 0, and replaying the fixture directory twice changes no row.

## Goal
Every stored GitHub delivery becomes clean relational rows (`pull_requests`, `pr_commits`, `pr_events`, `pushes`, `push_commits`, `pr_reviews`, `pr_review_comments`, `pr_review_threads`, `check_runs`, `deployments`, `deployment_statuses`, plus early `repo_commits` rows for branch commits) and triggers the right follow-up jobs: landed scan, reconciliation, PR snapshots and finals, comment attribution and production marking. The normalization functions are shared with the backfill (T26), so webhook rows and backfilled rows are identical.

## Read first
- SPECS.md §10 (GH-015 to GH-024, GH-031), §11 (ATT-024), §14 (PRD-006)
- 09 §5.0, §5.7 (client), §5.8 (normalization signatures), §5.9 (job handler pattern), §6.1–§6.2 (job kinds, payloads, dedupe keys), §6.3 (webhook → job), §10 A2, A4, A8, D4, D5, D6, G9, TS1 to TS9
- T05 task file (`enqueue`, `JobCtx`), T22 task file (`GithubClient`, repo upsert SQL in step 7), T04's DDL for the tables in Goal
- 03 §3.3 (pipeline diagram, production providers table), §3.6 (`pr_snapshot`, `pr_final` triggers)
- 04 §1.4 (all git host tables), §1.6 setting `production_environments`
- 02 D30, D33, D36
- GitHub docs "Webhook events and payloads" for the events below

## Context
- Each job's payload is `{delivery_id}` (parse it with a zod schema; a parse failure is `{ kind: "fail" }`). Load the delivery with `SELECT event, payload, received_at FROM webhook_deliveries WHERE org_id = $1 AND delivery_id = $2`. If the row is gone (deleted by retention), log a warning and return `{ kind: "done" }`.
- Every payload has `repository` and `installation`. Resolve `repository.id` to `repos.id` via the deployment-wide key `(provider = 'github', external_id = repository.id::text)` (09 §10 G36 item 11); the job runs in the org T22 stored the delivery under, which is the installation's org. If the repo is missing (the installation event was missed), create it with `ensureRepo` (step 2).
- Webhooks arrive out of order and sometimes twice. Every write is an upsert, and PR rows only move forward in time (guard on GitHub's `updated_at`, stored in `pull_requests.gh_updated_at`).
- `merge_method` is not in GitHub's payload. Leave it NULL; T33 sets it (09 §10 D5).
- Draft PRs: `pull_request.draft = true`. `ready_for_review_at` is set on the `ready_for_review` action, or equals `opened_at` when the PR was opened as non-draft.
- Review states arrive lowercase in webhooks (`approved`, `changes_requested`, `commented`, `dismissed`) and uppercase in REST (`APPROVED`, …, plus `PENDING`). Normalize to lowercase; ignore `pending`.
- Production: this task records deployments and enqueues `production_mark` for every successful production deployment. T29's `production_mark` checks the repo's effective provider and does nothing when it isn't `github_deployments` (PRD-002). This task never decides the provider.
- `push_record` calls the production hook `production.onPush(ctx.stores, org, repo_id, push_id)` (`@gitai/worker`, `Promise<Uuid | null>`) for every recorded push (09 §10 D6, signature fixed by G9). T05 creates the no-op placeholder for the `production` module (09 §10 D6); T38 implements it.
- **Multiple orgs (09 §10 G34, G36).** Each job runs inside `db.withOrg` for the delivery's org (the installation's org). Repo and installation upserts use the deployment-wide keys and never change `org_id`; only T47's `org_remap` moves them. `notes.hasNote` finds notes uploaded under any org (G36 item 9).
- What T04 already created: `pull_requests.head_sha`, `pull_requests.base_sha`, `UNIQUE (pr_id, action, occurred_at)` on `pr_events`, `UNIQUE` on `pushes.delivery_id`, and the column names `pr_review_comments.github_created_at` and `github_updated_at`. This task adds only `pull_requests.gh_updated_at` and `pr_review_comments.original_commit_id` (migration `2501`).

## You own
- `server/packages/worker/src/github/normalize.ts` (09 §5.8). Add `export * as normalize from "./normalize.js";` to `server/packages/worker/src/github/index.ts` (owned by T22) under the registration-line exception (09 §10 A4).
- `server/packages/worker/src/jobs/push_record.ts`, `pr_upsert.ts`, `review_upsert.ts`, `review_comment_upsert.ts`, `check_upsert.ts`, `deployment_upsert.ts` (replace T05 stubs; keep `export const handler: JobHandler`)
- `server/migrations/postgres/2501_pr_fields.sql`
- `server/packages/worker/test/normalize.int.test.ts`, `tests/e2e/test_T25_*.py`, `tests/mock-github/routes/t25_*.json`

## Interfaces you provide
09 §5.8 signatures (with 09 §10 D4 applied), plus helpers. All take a `tx` from `db.withOrg` and throw `AppError` on failure:
```ts
// @gitai/worker github/normalize
export function upsertPullRequest(tx: Tx, org: Uuid, repo_id: Uuid, pr: JsonValue): Promise<Uuid>;
export function recordPrEvent(tx: Tx, org: Uuid, pr_id: Uuid, action: string, actor: number | null, payload: JsonValue, at: Date): Promise<void>;
export function upsertReview(tx: Tx, org: Uuid, pr_id: Uuid, review: JsonValue): Promise<void>;
export function upsertReviewComment(tx: Tx, org: Uuid, pr_id: Uuid, comment: JsonValue): Promise<number /* GitHub comment id, 09 §10 D4 */>;
export function upsertReviewThread(tx: Tx, org: Uuid, pr_id: Uuid, thread: JsonValue): Promise<void>;
export function upsertCheckRun(tx: Tx, org: Uuid, repo_id: Uuid, run: JsonValue): Promise<void>;
export function upsertDeployment(tx: Tx, org: Uuid, repo_id: Uuid, deployment: JsonValue): Promise<Uuid>;
export function upsertDeploymentStatus(tx: Tx, org: Uuid, deployment_id: Uuid, status: JsonValue): Promise<void>;
export function recordPush(tx: Tx, org: Uuid, repo_id: Uuid, delivery_id: string, push: JsonValue): Promise<Uuid>;
export function upsertPrCommits(tx: Tx, org: Uuid, pr_id: Uuid, commits: JsonValue[]): Promise<void>;
// helpers
export function ensureRepo(tx: Tx, org: Uuid, installation_external_id: number, repo: JsonValue, now: Date): Promise<Uuid>;
export function findPr(tx: Tx, org: Uuid, repo_id: Uuid, number: number): Promise<Uuid | null>;
export function normalizeReviewState(s: string): "approved" | "changes_requested" | "commented" | "dismissed" | null;   // null for "pending"/"PENDING"
export function updateReviewTimestamps(tx: Tx, pr_id: Uuid, review: JsonValue): Promise<void>;   // step 9.3, reused by T26
```
`upsertReviewComment` returns a `number` (the GitHub comment id), per 09 §10 D4; 09 §5.8's listing still shows `Uuid` (see "TypeScript notes and open questions"). GitHub ids fit in 2^53 (09 §5.0); read the bigint column with `toSafeInt`.

## Interfaces you consume
- `GithubClient.paginate`, `GhError.intoOutcome` (T22).
- `jobs.enqueue(db, org, job, now)` (T05) with the payloads and dedupe keys of 09 §6.2; `notes.hasNote(tx, org, sha)` (T14; it reads through `note_for_commit`, so a note uploaded under another org counts, 09 §10 G36 item 9; if T14 isn't merged, call `note_for_commit` directly); `settings.value(tx, org, "production_environments", z.array(z.string()))` (09 §10 G36 item 14, G39 item 17).
- `production.onPush(stores: Stores, org: Uuid, repo_id: Uuid, push_id: Uuid): Promise<Uuid | null>` (`@gitai/worker`; T05 creates the no-op placeholder; T38 implements it). Don't create or edit `production.ts`.

## Steps
1. **Migration `2501_pr_fields.sql`:** `ALTER TABLE pull_requests ADD COLUMN IF NOT EXISTS gh_updated_at timestamptz;` and `ALTER TABLE pr_review_comments ADD COLUMN IF NOT EXISTS original_commit_id text;` (T28 blames outdated comments at that commit).
2. **`ensureRepo`**: look the installation and the repo up by `(provider, external_id)` with `db.withPlatform` first (09 §10 G39 item 5); if a row exists, update it inside `db.withOrg(<its org_id>)` and never change `org_id`. Otherwise upsert `git_installations` for `installation_external_id` (`ON CONFLICT (provider, external_id)`, never changing `org_id`), then run the repo upsert SQL from T22 step 7 (copy it, including `url_key` and the deployment-wide `ON CONFLICT (provider, external_id)` that leaves `org_id` alone; 09 §10 G36 item 11), returning `repos.id`; enqueue `repo_sync` `{repo_id}` (dedupe `repo_sync:{repo_id}`) only when the row was inserted (`RETURNING id, (xmax = 0) AS inserted`).
3. **Write the tests** listed under "Tests to write" for steps 4–12 and watch them fail.
4. **`upsertPullRequest(tx, org, repo_id, pr)`**: field mapping from the `pull_request` object (same shape in webhooks and `GET /repos/{o}/{r}/pulls/{n}`):
   | Column | JSON |
   |---|---|
   | `external_id` | `id` (as text) |
   | `number` | `number` |
   | `title` | `title` |
   | `base_ref`, `base_sha` | `base.ref`, `base.sha` |
   | `head_ref`, `head_sha` | `head.ref`, `head.sha` |
   | `state` | `"merged"` if `merged == true` or `merged_at` is not null, else `state` (`open` or `closed`) |
   | `merge_commit_sha` | `merge_commit_sha` when merged, else NULL |
   | `opened_at`, `closed_at`, `merged_at` | `created_at`, `closed_at`, `merged_at` |
   | `draft` | `draft` |
   | `author_github_user_id` | `user.id` |
   | `author_person_id` | `SELECT person_id FROM github_accounts WHERE github_user_id = user.id` (deployment-level table, read with `db.withPlatform`, 09 §10 G34 item 2; may be NULL) |
   | `additions`, `deletions`, `changed_files` | same names (absent in some payloads → keep the existing value) |
   | `labels` | `labels[].name` |
   | `head_repo_full_name` | `head.repo.full_name` when it differs from `base.repo.full_name` (fork PR), else NULL |
   | `gh_updated_at` | `updated_at` |
   SQL: `INSERT ... ON CONFLICT (repo_id, number) DO UPDATE SET <all columns> = EXCLUDED.<col> ... WHERE pull_requests.gh_updated_at IS NULL OR EXCLUDED.gh_updated_at >= pull_requests.gh_updated_at RETURNING id`. If no row is returned (an older event), `SELECT id` and return it. On insert, set `ready_for_review_at = opened_at` when `draft = false`. `merge_method` is never written here.
5. **`upsertPrCommits(tx, org, pr_id, commits)`**: `commits` are items from `GET /repos/{o}/{r}/pulls/{n}/commits` (fields `sha`, `commit.author.{email,date}`, `commit.committer.{email,date}`, `commit.message`, `parents[].sha`):
   - Upsert `pr_commits (pr_id, commit_sha, position)` with position = index; delete rows of this PR whose SHA is not in the list (the PR was force-pushed).
   - For each commit insert a `repo_commits` row if none exists: `(org_id, repo_id, commit_sha, author_email = lower(commit.author.email), committer_email = lower(commit.committer.email), authored_at = commit.author.date, committed_at = commit.committer.date, parent_count = len(parents), subject = first line of message, landed = false, created_by_platform = false, tracking = 'tracked' if hasNote else 'pending', pending_since = now if pending)` `ON CONFLICT DO NOTHING`. Never touch `landed` or `landed_at`.
   - `UPDATE pull_requests SET first_commit_at = (SELECT min(rc.authored_at) FROM repo_commits rc JOIN pr_commits pc ON pc.commit_sha = rc.commit_sha WHERE pc.pr_id = $1 AND rc.repo_id = <repo>) WHERE id = $1`.
   - The commits endpoint returns at most 250 commits; log a warning when a PR hits that limit.
6. **`recordPrEvent`**: `INSERT INTO pr_events (id, org_id, pr_id, action, actor_github_user_id, payload_subset, occurred_at) ... ON CONFLICT (pr_id, action, occurred_at) DO NOTHING`. `payload_subset` keeps only: `before`, `after` (synchronize), `label.name` (labeled, unlabeled), `requested_reviewer.login` or `requested_team.slug` (review_requested), `merged`. `occurred_at` = `pull_request.updated_at` (webhooks) or the timeline event's `created_at` (backfill).
7. **`pr_upsert` job** (event `pull_request`):
   1. Read `action`, `pull_request`, `repository`, `installation.id`, `sender.id`, `before`, `after`.
   2. Transaction A: `ensureRepo`, `upsertPullRequest`, `recordPrEvent` (every action, GH-017). On `ready_for_review` set `ready_for_review_at = COALESCE(ready_for_review_at, pull_request.updated_at)`.
   3. For actions `opened`, `reopened`, `synchronize`, `closed`: fetch commits with `ctx.github.paginate(installation, "/repos/{full_name}/pulls/{number}/commits")` **outside** any transaction, then transaction B: `upsertPrCommits`. GitHub errors → `err.intoOutcome(now, ctx.attempt)`.
   4. Follow-ups (enqueue in transaction B, or in transaction A for actions without B), with the payloads and dedupe keys of 09 §6.2:
      | Action | Enqueue |
      |---|---|
      | `opened`, `ready_for_review` | `pr_snapshot` `{pr_id, head_sha}` (dedupe `snap:{pr_id}:{head_sha}`) |
      | `reopened` | `pr_snapshot` `{pr_id, head_sha}` and `pr_final` `{pr_id}` (dedupe `final:{pr_id}`; T34 clears the earlier final rows, 09 §10 G29) |
      | `synchronize` | `reconcile_sync` `{pr_id, previous_head_sha: before, head_sha: after}` (dedupe `rsync:{pr_id}:{head_sha}`) |
      | `closed` and `merged == true` | `reconcile_merge` `{pr_id}` (dedupe `rmerge:{pr_id}`) |
      | `closed` and not merged | `pr_final` `{pr_id}` |
      | any other action | nothing |
8. **`push_record` job** (event `push`):
   1. `ensureRepo`. `recordPush`: `INSERT INTO pushes (id, org_id, repo_id, delivery_id, ref, before_sha, after_sha, forced, pusher_github_user_id, commit_count, distinct_commit_count, pushed_at) VALUES (..., ref, before, after, forced, sender.id, len(commits), count(commits[].distinct == true), to_timestamp(repository.pushed_at)) ON CONFLICT (delivery_id) DO NOTHING RETURNING id` (if `repository.pushed_at` is missing use the delivery's `received_at`; on conflict `SELECT id`). Insert `push_commits (push_id, commit_sha)` for each `commits[].id` `ON CONFLICT DO NOTHING`. `before_sha` and `after_sha` are kept for T33 and T34 (09 §10 D5).
   2. `default_branch` = `repos.default_branch`, else `repository.default_branch`.
   3. If `ref == "refs/heads/" + default_branch` and `deleted == false`: enqueue `landed_scan` `{repo_id, before_sha: before, after_sha: after, push_id}` (dedupe `landed:{repo_id}:{after}`) with `priority = 5`.
   4. Else if `ref` starts with `refs/heads/` and `deleted == false`: for each `commits[]` upsert `repo_commits` with `landed = false`, `author_email = lower(author.email)`, `committer_email = lower(committer.email)`, `authored_at = timestamp`, `subject` = first line of `message`, `first_pushed_at = pushed_at`, `tracking` = `tracked` if `notes.hasNote` else `pending` (with `pending_since = now`); on conflict only `first_pushed_at = LEAST(repo_commits.first_pushed_at, EXCLUDED.first_pushed_at)`.
   5. Tags (`refs/tags/*`) and deletions: nothing more here.
   6. After the transaction commits, call `production.onPush(ctx.stores, org, repo_id, push_id)` (`@gitai/worker`, `Promise<Uuid | null>`) for every push (branch, tag or deletion). An error from it → `{ kind: "retry", after_ms: jobs.defaultBackoffMs(ctx.attempt), reason }` (the push row is already stored; the retry is idempotent).
9. **`review_upsert` job** (event `pull_request_review`):
   1. `ensureRepo`; `pr_id = findPr(number)`; if missing, `upsertPullRequest` from `payload.pull_request`.
   2. `upsertReview`: `pr_reviews (org_id, github_review_id = review.id, pr_id, reviewer_github_user_id = review.user.id, state = normalizeReviewState(review.state), commit_id = review.commit_id, body = review.body, submitted_at = review.submitted_at, dismissed_at = CASE action WHEN 'dismissed' THEN pull_request.updated_at END)` `ON CONFLICT (github_review_id) DO UPDATE SET state, body, dismissed_at = COALESCE(EXCLUDED.dismissed_at, pr_reviews.dismissed_at)`. Skip `pending` reviews.
   3. `updateReviewTimestamps`: `UPDATE pull_requests SET first_review_at = LEAST(COALESCE(first_review_at, $t), $t)` when the reviewer is not the PR author and the state is not `dismissed`; `approved_at = LEAST(COALESCE(approved_at, $t), $t)` when the state is `approved` (`$t` = `submitted_at`).
10. **`review_comment_upsert` job** (events `pull_request_review_comment` and `pull_request_review_thread`):
    - Resolve `pr_id` with `findPr(payload.pull_request.number)`; if missing, `upsertPullRequest` from `payload.pull_request`.
    - Comment events: `upsertReviewComment` writes `pr_review_comments (org_id, github_comment_id = comment.id, pr_id, review_id = comment.pull_request_review_id, author_github_user_id = comment.user.id, path, commit_id, original_commit_id = comment.original_commit_id, line, original_line, side, in_reply_to = comment.in_reply_to_id, body, github_created_at = comment.created_at, github_updated_at = comment.updated_at)` `ON CONFLICT (github_comment_id) DO UPDATE SET body, line, side, github_updated_at WHERE EXCLUDED.github_updated_at >= pr_review_comments.github_updated_at`. Action `deleted` → `DELETE` the row and, in the same transaction, `UPDATE pull_requests SET updated_at = $now WHERE id = $pr_id` (`$now` = `ctx.stores.clock.now()`) so T30's watermark sync sees the change. After `created` or `edited`, enqueue `comment_attribution` `{comment_id: comment.id}` (a number, 09 §10 D4; dedupe `cattr:{id}`).
    - Thread events: `upsertReviewThread` writes `pr_review_threads (org_id, github_thread_id = thread.node_id, pr_id, path, line, side, resolved = (action == 'resolved'), resolved_by_github_user_id = sender.id if resolved, resolved_at = pull_request.updated_at if resolved)`, with `path`, `line`, `side` from `thread.comments[0]`. Then `UPDATE pr_review_comments SET thread_id = $node_id WHERE github_comment_id = ANY($ids)` for `thread.comments[].id`.
11. **`check_upsert` job** (events `check_run`, `check_suite`, `workflow_run`):
    - `check_run`: `upsertCheckRun` writes `check_runs (org_id, github_check_run_id = check_run.id, repo_id, head_sha, name, app_slug = check_run.app.slug, status, conclusion, started_at, completed_at, check_suite_id = check_run.check_suite.id)`, upsert on the primary key.
    - `workflow_run`: `UPDATE check_runs SET workflow_run_id = workflow_run.id, run_attempt = workflow_run.run_attempt WHERE org_id = $1 AND repo_id = $2 AND check_suite_id = workflow_run.check_suite_id`.
    - `check_suite`: no rows (stored raw only).
12. **`deployment_upsert` job** (events `deployment`, `deployment_status`):
    - `upsertDeployment` writes `deployments (id, org_id, repo_id, provider = 'github_deployments', external_id = deployment.id::text, sha, ref, environment, is_production = lower(environment) ∈ setting production_environments, actor_github_user_id = deployment.creator.id, created_at = deployment.created_at)`, upsert on `(org_id, provider, external_id)`.
    - `deployment_status`: upsert the deployment from `payload.deployment` first, then `deployment_statuses (org_id, github_status_id = deployment_status.id, deployment_id, state, created_at)` and `UPDATE deployments SET status = <state>`. If `state == 'success'`: `UPDATE deployments SET succeeded_at = COALESCE(succeeded_at, $status_created_at)` (GH-023), and if `is_production` enqueue `production_mark` `{repo_id, deployment_id}` (dedupe `prod:{deployment_id}`).
13. **Mock routes** (`tests/mock-github/routes/t25_pr_commits.json`): `GET /repos/acme/alpha/pulls/{n}/commits` returning the PR's commits for the fixtures used in tests (the e2e helper can also register them at runtime with real SHAs).

## Rules and edge cases
- GitHub calls happen outside DB transactions; each job writes in as few transactions as listed.
- `sender` may be a bot; store its id like any user. All actors are stored as GitHub user ids, never resolved to people here (GH-031).
- A PR from a deleted fork has `head.repo = null` → `head_repo_full_name = NULL`.
- Never set `landed` here. Only T24 does.
- Deleting a branch (`deleted == true`) records the push, calls `on_push`, and does nothing else.
- Idempotency: replaying any delivery twice leaves identical rows and enqueues nothing new while the first jobs are active (dedupe keys).
- Use `ctx.stores.clock.now()` for `now`.

## Tests to write
Integration tests (`server/packages/worker/test/normalize.int.test.ts`, integration Postgres; payloads from `tests/fixtures/github/`; GitHub API stubbed by an in-process `node:http` server on `127.0.0.1:0`):
- `pr_opened_creates_pr_and_snapshot_job` (GH-017, GH-018): `pull_request/opened.json` → `pull_requests` row (state `open`, `draft = false`, `ready_for_review_at = opened_at`, `head_sha` set, `merge_method` NULL), one `pr_events` row `opened`, `pr_commits` from the stub, job `pr_snapshot`.
- `pr_lifecycle_events` (GH-017): `opened`, `edited`, `ready_for_review`, `synchronize`, `closed_merged_alpha` in order → one `pull_requests` row in state `merged` and 5 `pr_events` rows with those actions.
- `pr_out_of_order_does_not_regress`: apply `closed_merged_alpha` then `opened` (older `updated_at`) → state stays `merged`.
- `pr_synchronize_enqueues_reconcile_sync` (GH-018): payload `before`/`after` copied into the job.
- `pr_merged_enqueues_reconcile_merge` and `pr_closed_unmerged_enqueues_pr_final` (GH-018).
- `pr_reopened_enqueues_snapshot_and_final` (FUN-008): `reopened` → one `pr_snapshot` and one `pr_final` job.
- `pr_merged_twice_one_reconcile_job` (REC-001): process the same `closed` + `merged = true` delivery twice → exactly one `reconcile_merge` job with dedupe key `rmerge:{pr_id}`.
- `comment_deleted_touches_pr` (lets T30 sync deletions): a `deleted` comment event → row gone and `pull_requests.updated_at` advanced.
- `comment_stores_original_commit_id`: an outdated comment fixture → `original_commit_id` stored.
- `pr_labeled_enqueues_nothing` (GH-018): `labeled.json` → none of the four lifecycle jobs.
- `fork_pr_head_repo` (GH-017): a fork PR fixture → `head_repo_full_name` = the fork's full name.
- `draft_then_ready`: `opened` with `draft = true` → `ready_for_review_at` NULL; `ready_for_review` → set.
- `push_default_branch_enqueues_landed_scan` (GH-015, GH-016): `push/alpha_main.json` → `pushes` and `push_commits` rows, job `landed_scan` with `before`, `after`, `push_id`, priority 5, dedupe `landed:{repo_id}:{after}`.
- `push_feature_branch_records_commits` (GH-016, ATT-024): `push/alpha_feature.json` → `repo_commits` rows `landed = false`, `first_pushed_at` set, no `landed_scan`.
- `push_calls_production_hook` (GH-016, PRD-006): with a test double for `production.onPush` that counts calls, `push/alpha_tag_v1.json` and `push/alpha_main.json` → 2 calls.
- `review_states_normalized` (GH-019): each `pull_request_review/*.json` → expected lowercase state; `first_review_at` and `approved_at` set correctly; the PR author's own review doesn't set `first_review_at`; `dismissed` → `dismissed_at` set on the same row.
- `comment_and_thread` (GH-020, GH-021): `pull_request_review_comment/created.json` then `pull_request_review_thread/resolved.json` → comment row with `body`, `github_created_at` and `thread_id`, thread `resolved = true`; job `comment_attribution` with payload `{"comment_id": <number>}`.
- `workflow_run_sets_attempt` (GH-022): `check_run/completed_failure.json` then `workflow_run/completed_attempt2.json` → `run_attempt = 2` and `conclusion = 'failure'` on the matching row.
- `deployment_success_production_marks` (GH-023): with `production_environments = ["production","prod"]`, `deployment_status/success_production.json` → `is_production = true`, `succeeded_at` set, a `deployment_statuses` row, job `production_mark`; `success_staging` → `is_production = false`, `succeeded_at` set, no job.
- `replay_twice_is_idempotent` (GH-005, GH-024): run every fixture twice → identical table contents (excluding `updated_at`) and the same job count.

E2E (`tests/e2e/test_T25_rows.py`):
- `test_T25_pr_lifecycle`: on `acme/alpha` push a branch, open a PR, push again, review, comment, merge (fixtures with real SHAs via overrides) → rows in `pull_requests`, `pr_commits`, `pr_events` (opened, synchronize, closed), `pr_reviews`, `pr_review_comments`, `pushes`; jobs `pr_snapshot`, `reconcile_sync`, `reconcile_merge`, `landed_scan`, `comment_attribution` exist.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `task test:integration` exits 0 (it runs `server/packages/worker/test/normalize.int.test.ts`).
- [ ] `task test:e2e -- -k T25` exits 0.
- [ ] After replaying the full fixture directory: `SELECT count(*) FROM jobs WHERE kind IN ('push_record','pr_upsert','review_upsert','review_comment_upsert','check_upsert','deployment_upsert') AND status <> 'done'` returns 0.
- [ ] Replaying the fixture directory a second time changes no row in the tables listed in Goal (compare `md5` of `SELECT ... ORDER BY` dumps that exclude `updated_at`).
- [ ] `task fmt` and `task lint` exit 0; 09 §9 checklist.
- [ ] Hand-off notes filled in; the PR's Evidence block is the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
Landed scan and classification (T24), snapshots and finals (T34), reconciliation and `merge_method` (T33), comment line attribution (T28), production marking and provider choice (T29, T38), identity linking (T27), backfill orchestration (T26).

## Hand-off notes
- Migration `2501` adds `pull_requests.gh_updated_at` and `pr_review_comments.original_commit_id` (contract addition for 09 §3.2; T28 uses it).
- `upsertReviewComment` returns the GitHub comment id (a `number`), per 09 §10 D4; `comment_attribution.comment_id` is that id.
- `merge_method` stays NULL until T33.
- `production_mark` is enqueued for every successful production deployment; T29 drops it when the repo's provider isn't `github_deployments`.
- `push_record` calls `production.onPush(stores, org, repo_id, push_id)` (09 §10 G9).
- `worker/src/github/index.ts` got one line `export * as normalize from "./normalize.js";`.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- **Conflict: return type of `upsertReviewComment`.** 09 §5.8 (TypeScript) declares `Promise<Uuid /*comment row*/>`, while 09 §10 D4 says the return value and `comment_attribution.comment_id` are the GitHub comment id (`i64`), and 09 §6.2 gives the payload `{comment_id}`. Per the precedence rule (§10 wins over §1–§9) this file follows D4 and returns a `number`. The integrator should correct the §5.8 listing.
- **Transaction handle.** The Rust functions took `&mut PgConnection`; the TypeScript functions take `tx: Tx` (a Kysely `Transaction`). The SQL in the steps may be issued with Kysely's `sql` tag and bound parameters (the conditional `ON CONFLICT ... WHERE` upsert and `RETURNING ..., (xmax = 0) AS inserted` cannot be expressed in the query builder alone).
- **`production.onPush` and `jobs.defaultBackoffMs`** are names assumed from 09 §10 G9 and the Rust helpers (T05, T38 define them).

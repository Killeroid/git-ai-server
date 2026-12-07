# T30 — `facts_sync`: Postgres → ClickHouse facts and copies

> Incorporates 09 §10 amendments: A1, A8, E3, G34, G36, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M4 |
| Wave | 5 |
| Size | M |
| Depends on | T05 |
| Blocks | T35, T47, T50 |
| Implements | FCT-002, FCT-004, FCT-005, FCT-006, FCT-007, FCT-008, FCT-013, FCT-014, FCT-001 (partly: the schedule row is T05's), FCT-009 (partly: engines are created by T04), PRD-012 (partly: `in_production_at` and `merged_at` reach ClickHouse) |
| Branch | `task/T30-facts-sync` |

**Goal:** every 2 minutes, copy GitHub activity and the git attribution tables from Postgres into ClickHouse, shaped for analytics and with person ids resolved, so Cube can read everything from ClickHouse (D46).

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/worker exec vitest run test/facts_sync.int.test.ts` and `task test:e2e -- -k T30` exit 0.

## Goal
Every 2 minutes, GitHub activity and the git attribution tables that live in Postgres are copied into ClickHouse, shaped for analytics, with person ids resolved, so that Cube can join everything inside one database (D32, D46). After this task, ClickHouse holds `fact_pr`, `fact_pr_review`, `fact_pr_review_comment`, `fact_check_run`, `fact_push`, `fact_deployment`, and copies of `repo_commits`, `note_sessions` and `note_ranges`, never more than one `facts_sync` run (about 2 minutes) behind Postgres.

## Read first
- SPECS.md §15: FCT-001, FCT-002, FCT-004 to FCT-009, FCT-013, FCT-014; §14: PRD-012.
- 02 D32, D46; 04 §3.2b (GitHub activity facts), §3.2d (copies), §3.6 (dictionaries).
- T04's ClickHouse DDL for the tables below (docs/tasks/T04-schemas-migrations.md): it is what exists when you start.
- 09 §3.1 (`updated_at` on every table), §3.2 (`facts_sync_watermarks`), §3.4 (ClickHouse ownership), §6.2 (`facts_sync {}`), §6.4, §10 A8, §10 E3.
- 07 §2.3 (what the review and delivery metrics need).

## Context
- Change detection uses `updated_at` (maintained by the trigger `set_updated_at()` on every Postgres table). Watermarks per source table are stored in `facts_sync_watermarks(table_name, watermark)`, one row per table for the whole deployment (09 §10 G36 item 5).
- Postgres sets `updated_at = now()`, which is the transaction start, so a long transaction can commit rows whose `updated_at` is older than the current watermark. Read with a 5-minute overlap (`watermark − 5 min`). Re-inserting a row is harmless because the targets are `ReplacingMergeTree`.
- Engines as T04 created them (don't change them): the six GitHub facts use `ReplacingMergeTree(updated_at)` keyed by their natural id; the copies `repo_commits`, `note_sessions`, `note_ranges` use `ReplacingMergeTree(updated_at, is_deleted)`. `updated_at` is the Postgres row's `updated_at`. When two inserted rows have the same key and the same `updated_at` (for example a person re-sync), ClickHouse keeps the last inserted one, which is what we want.
- ClickHouse readers must use `FINAL` (or `argMax`) on these tables. With `is_deleted`, `FINAL` drops rows whose newest version has `is_deleted = 1`.
- Person ids: GitHub activity rows store `github_user_id`; the person comes from `github_accounts`. When a link changes later (T27), the dependent rows must be re-copied even though their own `updated_at` didn't move.
- PR AI shares: T34 writes `pull_requests.{ai_share_landed, ai_share_peak, landed_lines, landed_ai_lines}` (migration `3401`). Copy them from Postgres like any other column (09 §10 E3); don't compute them from ClickHouse.
- Release counts: T29 writes `deployments.{commits_released, ai_lines_released}` (migration `2901`). Copy them (09 §10 E3).
- Deletions in Postgres (rare: erasure, a deleted review comment, superseded note ranges) are not seen by the watermark scan. Handle the two known cases in steps 6 and 8. Erasure deletes from ClickHouse directly (T41).

**Multiple orgs (09 §10 G34, G36, D63).** `facts_sync` is a deployment-level job (`org_id` NULL): it runs with `db.withPlatform`, reads every org's rows and copies `org_id` with every row; watermarks are per `table_name` (G36 item 5). New copies: `org_memberships` and `team_managers` (for Cube's team and external-contributor dimensions). Note copies keep the uploader's `org_id`; joins from repo-bound facts to `note_sessions` match on `commit_sha` (and `session_key`) without an org filter, so a note uploaded under another org still supplies agent and model (G36 item 9).

## You own
- `server/packages/worker/src/jobs/facts_sync.ts` (replace stub; export `handler`) and helper directory `server/packages/worker/src/facts/` (`index.ts` and one kebab-case file per target table, for example `fact-pr.ts`; add `export * from "./facts/index.js";` to `worker/src/index.ts` only if another package needs it, a registration line under 09 §10 A4)
- `server/migrations/clickhouse/3001_facts_versions.sql`
- `server/packages/worker/test/facts_sync.int.test.ts`, `tests/e2e/test_T30_*.py`

## Interfaces you provide
- Job `facts_sync {}` (dedupe `facts_sync`; scheduled every 120 s by T05's `job_schedules` row).
- ClickHouse tables kept current: `fact_pr`, `fact_pr_review`, `fact_pr_review_comment`, `fact_check_run`, `fact_push`, `fact_deployment`, `repo_commits`, `note_sessions`, `note_ranges`, `org_memberships`, `team_managers` (schemas per T04 plus migration `3001`, which adds the last two as `ReplacingMergeTree(updated_at, is_deleted)` copies keyed `(org_id, person_id)` and `(org_id, team_id, person_id)` if T04 didn't create them).
- Migration `3001_facts_versions.sql` (09 §10 A8, E3; every statement `IF NOT EXISTS`):
  ```sql
  ALTER TABLE gitai.fact_pr ADD COLUMN IF NOT EXISTS landed_lines Nullable(UInt32),
                            ADD COLUMN IF NOT EXISTS landed_ai_lines Nullable(UInt32),
                            ADD COLUMN IF NOT EXISTS synced_at DateTime64(3, 'UTC') DEFAULT now64(3);
  ALTER TABLE gitai.fact_pr_review         ADD COLUMN IF NOT EXISTS synced_at DateTime64(3, 'UTC') DEFAULT now64(3);
  ALTER TABLE gitai.fact_pr_review_comment ADD COLUMN IF NOT EXISTS synced_at DateTime64(3, 'UTC') DEFAULT now64(3);
  ALTER TABLE gitai.fact_check_run         ADD COLUMN IF NOT EXISTS synced_at DateTime64(3, 'UTC') DEFAULT now64(3);
  ALTER TABLE gitai.fact_push              ADD COLUMN IF NOT EXISTS synced_at DateTime64(3, 'UTC') DEFAULT now64(3);
  ALTER TABLE gitai.fact_deployment        ADD COLUMN IF NOT EXISTS synced_at DateTime64(3, 'UTC') DEFAULT now64(3);
  ```
  `synced_at` records when the row was copied (for lag measurement). It is not the engine's version column; see Hand-off notes.

## Interfaces you consume
`Stores` (`pg`, `ch`, `clock`) and the `ch.insertRows` batch insert helper from `@gitai/core` (T03), `db.withPlatform`. Nothing from other feature tasks; the data appears as T24, T25, T27, T29, T33 and T34 write it. In tests, seed Postgres rows directly.

## Steps
1. Write the vitest integration tests and the e2e test from "Tests to write" first; run them and confirm they fail against the stub.
2. **Migration.** Add `3001_facts_versions.sql` exactly as above. Run `task migrate`; confirm `DESCRIBE gitai.fact_pr` shows the new columns. If a T04 table differs from the columns used in steps 4–8, adapt the step's SQL to T04's columns and record the difference in hand-off notes; never drop or recreate a table.
3. **Loop structure** (`facts_sync.ts`). For each source, in this fixed order: `pull_requests`, `pr_reviews`, `pr_review_comments`, `check_runs`, `pushes`, `deployments` (+ `deployment_statuses`), `repo_commits`, `notes` (drives `note_sessions` and `note_ranges`), `org_memberships`, `team_managers`, `github_accounts` (person re-sync). For each source run `sync<Source>(ctx)` (for example `syncPullRequests`), which:
   1. reads `watermark` (default `1970-01-01T00:00:00Z`) and sets the cursor to `(watermark − 5 minutes, <smallest key>)` (timestamps are `Date` in memory; compare and pass them to Postgres as `Date`, so microsecond precision of `updated_at` is not lost: select `updated_at` as text with `to_char(... 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')` for the cursor and watermark, and parse to `Date` only for ClickHouse `DateTime64(3)`);
   2. selects changed rows of every org (inside `db.withPlatform`) with keyset pagination: `WHERE (updated_at, <pk>) > ($cursor_ts, $cursor_pk) ORDER BY updated_at, <pk> LIMIT 5000`, where `<pk>` is the table's primary key from T04 (`id`, `github_review_id`, `github_comment_id`, `github_check_run_id`, `(org_id, repo_id, commit_sha)`, `(org_id, commit_sha)`, `(org_id, person_id)`, `(team_id, person_id)`, `github_user_id`); each copied row keeps its own `org_id`;
   3. builds ClickHouse rows and inserts them with `ch.insertRows` (`updated_at` = the Postgres value; `synced_at = stores.clock.now()`);
   4. moves the cursor to the last row's `(updated_at, pk)`;
   5. repeats until a batch has fewer than 5,000 rows or 50,000 rows have been copied this run (log the backlog and continue next run);
   6. only after every insert of the run succeeded, stores `watermark = max(updated_at)` copied (unchanged if nothing was copied).
   One source failing logs an error, keeps its old watermark, and the job continues with the next source; the job returns `{ kind: "retry", after_ms: 60_000, reason: "source sync failed" }` if any source failed, else `{ kind: "done" }`.
4. **`fact_pr`** from `pull_requests` (one row per PR):
   - `author_person_id` = `github_accounts.person_id` for `author_github_user_id` (fallback `pull_requests.author_person_id`).
   - `draft_seconds`: sum of intervals in draft, from `pr_events` ordered by `occurred_at`. A draft period starts at `opened` (if the PR was opened as draft: `ready_for_review_at > opened_at`, or a `ready_for_review` event exists before any `converted_to_draft`) or at `converted_to_draft`, and ends at `ready_for_review`, `closed` or now. Implement in TypeScript over the PR's events (a pure function `draftSeconds(events, now)` with a unit test).
   - `first_commit_at`, `ready_for_review_at`, `first_review_at`, `approved_at`, `merged_at`, `closed_at`, `opened_at`, `additions`, `deletions`, `state`, `merge_method` copied (NULL `merge_method` → empty string).
   - `review_rounds` = `(SELECT count(*) FROM pr_reviews WHERE pr_id=$1 AND state='changes_requested') + 1` (07 M22).
   - `ci_failures` = count of `check_runs` with `conclusion='failure'` whose `head_sha` is in the PR's `pr_commits`; `ci_reruns` = count with `run_attempt > 1` on the same set.
   - `ai_share_landed`, `ai_share_peak`, `landed_lines`, `landed_ai_lines` copied from `pull_requests` (NULL stays NULL).
5. **`fact_pr_review`** from `pr_reviews`: `reviewer_person_id` via `github_accounts`; `comment_count` = `count(*) FROM pr_review_comments WHERE review_id = github_review_id`; `ai_share_at_review` = AI share of the `fact_pr_snapshot` rows with `head_sha = pr_reviews.commit_id`: `sum(ai_lines) / nullIf(sum(ai_lines + human_lines), 0)` (NULL if no snapshot). Also copy `repo_id` (via `pull_requests`).
6. **`fact_pr_review_comment`** from `pr_review_comments`: `author_person_id`; `created_at` = `github_created_at`; `target_kind`, `target_session_key` (NULL → empty string); `agent`, `model` from `note_sessions` joined on `commit_sha = target_origin_commit AND session_key = target_session_key`, with no `org_id` condition because the note may sit under its uploader's org (empty strings when absent; 09 §10 E3, G36 item 9); `is_reply = in_reply_to IS NOT NULL`; `thread_resolved` from `pr_review_threads.resolved` via `thread_id` (0 if NULL).
   Deleted comments (T25 deletes the Postgres row): for every PR whose `pull_requests.updated_at` moved past the watermark in this run, read the comment ids ClickHouse has for that PR (`SELECT comment_id FROM gitai.fact_pr_review_comment FINAL WHERE org_id={org:UUID} AND pr_id={pr:UUID}` through `ch.exec` with query parameters), compare with Postgres, and run `DELETE FROM gitai.fact_pr_review_comment WHERE org_id={org:UUID} AND comment_id IN ({ids:Array(UInt64)})` (lightweight delete). This needs T25 to touch the parent PR's `updated_at` when it deletes a comment; see Hand-off notes.
7. **`fact_check_run`** from `check_runs` (`check_run_id = github_check_run_id`; `pr_id` = the PR whose `pr_commits` contains `head_sha`, the latest PR if several, else NULL). **`fact_push`** from `pushes` (`is_default_branch = (ref = 'refs/heads/' || repos.default_branch)`, `pusher_person_id` via `github_accounts`). **`fact_deployment`** from `deployments`: `provider`, `environment`, `is_production`, `sha`, `status` = the latest `deployment_statuses.state` (else `deployments.status`), `created_at`, `succeeded_at`, `commits_released` and `ai_lines_released` from the `deployments` columns (NULL → 0). A change in `deployment_statuses` must re-copy its deployment: also select deployments whose statuses' `updated_at` moved past the watermark.
8. **Copies.**
   - `repo_commits` → ClickHouse `repo_commits` (the columns in T04's ClickHouse DDL, `is_deleted = 0`). This carries `in_production_at`, `landed_at` and `tracking` to ClickHouse.
   - `notes` changed since the watermark → process the changed `commit_sha`s in groups of 500. For each group: insert the current Postgres `note_sessions` and `note_ranges` rows (`is_deleted = 0`, `updated_at` from Postgres); then read the keys ClickHouse has for those SHAs (`FINAL`), and for every key no longer in Postgres insert a tombstone row with the same key, `is_deleted = 1` and `updated_at = stores.clock.now()`.
8a. **Membership copies.** `org_memberships` and `team_managers` → their ClickHouse copies with `is_deleted = 0`; rows deleted in Postgres (membership removed, manager removed) are found by comparing the keys ClickHouse has for the changed orgs with Postgres and written as tombstones (`is_deleted = 1`), as in step 8.
9. **Person re-sync** (all orgs). `github_accounts` (deployment-level) rows with `updated_at` past the watermark → collect their `github_user_id`s → re-copy `pull_requests` (by `author_github_user_id`), `pr_reviews` (`reviewer_github_user_id`), `pr_review_comments` (`author_github_user_id`), `pushes` (`pusher_github_user_id`) for those ids, regardless of their own `updated_at`.
10. **Rebuild.** Resetting a table's watermark (deleting its `facts_sync_watermarks` row) must make the next run re-copy that table from the beginning. Nothing else is needed for a rebuild after ClickHouse loss (FCT-013); T43's runbook uses this.
11. Log one line per run: rows copied per target, duration, and lag (`now − oldest unsynced updated_at`).

## Rules and edge cases
- Read from ClickHouse only for `ai_share_at_review`, the deleted-comment check and the note-key tombstones; never to decide which Postgres rows to copy.
- Inserts use the T03 batch helper `ch.insertRows` (`async_insert=1, wait_for_async_insert=1`). GitHub ids (`github_review_id`, `github_comment_id`, `github_check_run_id`, `github_user_id`) fit in 2^53 and may be converted with `toSafeInt`; ClickHouse `UInt64` values read back are strings (09 §5.0).
- All timestamps written as UTC `DateTime64(3)`.
- A run with no Postgres changes must finish in under 2 s on the fixture org; a run must stop after 50,000 rows per source (step 3.5).
- Idempotent: a forced re-run produces the same `FINAL` results.
- No person-level column is added beyond those in T04's DDL (D41).

## Tests to write
Vitest integration (`server/packages/worker/test/facts_sync.int.test.ts`, Postgres + ClickHouse; run with `task test:integration` or `pnpm --filter @gitai/worker exec vitest run test/facts_sync.int.test.ts` after `task stack:stores`). Case names are unchanged:
- `copies_pr_with_derived_fields`: PR with events opened (draft) → ready_for_review after 3600 s → closed; 2 `changes_requested` reviews and 1 approval; 1 failed and 1 rerun check on its head → `fact_pr FINAL`: `draft_seconds=3600`, `review_rounds=3`, `ci_failures=1`, `ci_reruns=1`.
- `watermark_advances_and_is_idempotent`: 3 changed PRs → 3 rows in `fact_pr FINAL`, watermark = greatest `updated_at`; a second run leaves `count() FINAL` and every value unchanged.
- `watermark_kept_on_insert_failure`: make the ClickHouse insert fail (give the handler a `Stores` whose ClickHouse client points at a closed port for that run) → the watermark is unchanged; the next healthy run copies the rows.
- `keyset_pagination_terminates`: 12,000 PRs with the same `updated_at` → one run copies all 12,000 and returns.
- `person_link_change_resyncs`: review by user 502 synced with NULL person; link 502 → bob in `github_accounts`; next run → `fact_pr_review.reviewer_person_id = bob` (FINAL).
- `note_version_replaces_ranges`: note v1 with 2 ranges synced; v2 with 1 range → ClickHouse `note_ranges FINAL` has exactly 1 row for the SHA.
- `ai_share_copied_from_pull_requests`: `pull_requests.ai_share_landed = 0.3`, `landed_lines = 100`, `landed_ai_lines = 30` → the same values in `fact_pr FINAL`; a PR with NULL shares → NULL in `fact_pr`.
- `review_comment_agent_model`: comment with `target_origin_commit = C`, `target_session_key = s1`, `note_sessions(C, s1, agent 'claude', model 'opus')` → `fact_pr_review_comment` row has `agent='claude'`, `model='opus'`.
- `deleted_comment_removed`: comment deleted in Postgres and the parent PR's `updated_at` touched → absent from `fact_pr_review_comment FINAL` after the run.
- `deployment_status_change_resyncs`: new `success` status → `fact_deployment.status='success'`; `deployments.commits_released = 2` → `fact_deployment.commits_released = 2`.
- `reset_watermarks_rebuilds`: truncate every target table, delete all `facts_sync_watermarks` rows, run → every target's `count() FINAL` equals its Postgres source count.

E2E (`tests/e2e/test_T30_sync.py`):
- `test_T30_counts_match`: after the T25 lifecycle scenario, `wait_for(..., timeout=180)` → for each pair (Postgres table, ClickHouse table) the counts match: `pull_requests`/`fact_pr`, `pr_reviews`/`fact_pr_review`, `pr_review_comments`/`fact_pr_review_comment`, `check_runs`/`fact_check_run`, `pushes`/`fact_push`, `deployments`/`fact_deployment`, `repo_commits`/`repo_commits`, `note_sessions`/`note_sessions`, `note_ranges`/`note_ranges` (ClickHouse counted with `FINAL`).

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `task migrate` applies `3001` on a fresh database and again with no error.
- [ ] `pnpm --filter @gitai/worker exec vitest run test/facts_sync.int.test.ts` exits 0 (with `task stack:stores` running).
- [ ] `task test:e2e -- -k T30` exits 0.
- [ ] While the stack is idle, `SELECT table_name, watermark FROM facts_sync_watermarks` lists every source table, each watermark equal to `max(updated_at)` of its table.
- [ ] A run with no changes completes in < 2 s on the fixture org (from the run's log line).
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, `task test`).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs; its Evidence block is the real, unedited output of the Definition-of-done commands run on a committed tree (never retyped).

## Out of scope
`fact_landed_attribution` (T24 writes it directly), funnel facts (T34), OTel and git-ai event facts (T16–T18), line lifecycle (Phase 2), deleting erased persons' rows (T41), the `job_schedules` row (T05).

## Hand-off notes
- 09 §10 E3 and SPECS FCT-009 say the synced facts get `synced_at` as their version column. T04 already created them as `ReplacingMergeTree(updated_at)`, and a ClickHouse engine's version column can't be changed by `ALTER`. This task adds `synced_at` as a plain column and relies on `updated_at` plus "last insert wins on equal versions". Ask the integrator to amend E3 and FCT-009 to match.
- T25 must touch the parent PR's `updated_at` (`UPDATE pull_requests SET updated_at = now() WHERE id = $pr_id`) when it deletes a review comment; otherwise step 6 never sees the deletion. Raise with the integrator if T25 doesn't.
- T35 must use `FINAL` on every `ReplacingMergeTree` table listed here.
- T34 doesn't need to touch ClickHouse `fact_pr`: its Postgres update moves `pull_requests.updated_at`, and the next run copies the shares.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- Postgres `timestamptz` has microsecond precision and `Date` has millisecond precision. Round-tripping a watermark through `Date` can move the keyset cursor backwards by under 1 ms, which only causes harmless re-copies (targets are `ReplacingMergeTree`); but it must never move forward past an unseen row. Suggested default: keep cursor and watermark as ISO strings with microseconds as described in step 3.1, and convert to `Date` only for the ClickHouse insert.
- `facts_sync_watermarks.watermark` is `timestamptz`; read it with the same text formatting.

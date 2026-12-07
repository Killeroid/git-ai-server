# T34 — PR snapshots, PR final, funnel facts

> Incorporates 09 §10 amendments: A1, A8, D5, D7, E3, G29, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M6 |
| Wave | 9 |
| Size | M |
| Depends on | T33 |
| Blocks | T32, T35, T50 |
| Implements | FUN-002, FUN-003, FUN-004, FUN-005, FUN-006, FUN-007, FUN-008, FUN-009, FUN-001 (partly: T25 and T33 enqueue the snapshots), MET-021 (partly: the `fact_pr_final` data and view; the Cube measure is T35), NFR-004 (partly: `pr_snapshot` meets the p95 target) |
| Branch | `task/T34-pr-snapshot-funnel` |

**Goal:** record per-session AI line counts at every PR head (`pr_snapshot`) and, when a PR closes, the peak, landed and rejected AI lines per session plus the PR's AI shares (`pr_final`).

**Done when:** every box in "Definition of done" is ticked; in short: `task migrate` applies `3401`, `pnpm --filter @gitai/worker exec vitest run src/jobs/pr_funnel.test.ts` and `task test:e2e -- -k T34` exit 0.

## Goal
Measure how many AI-written lines a pull request had at its peak and how many actually landed on the default branch, per AI session. That gives **funnel stage 3, review rejection** (07 M14): AI lines removed during review, or never merged. When done, every PR head gets a snapshot row set in ClickHouse, and every closed PR gets final rows with `peak_ai_lines`, `landed_ai_lines` and `rejected_ai_lines` per session, plus the PR-level AI shares that the review and delivery metrics need.

## Read first
- SPECS.md §13: FUN-001 to FUN-009; §16: MET-021.
- 09 §3.4 (you write `fact_pr_snapshot`, `fact_pr_final`), §3.3 (migration numbering), §5.5 (`Mirror.netAddedLines`, `mergeBase`), §5.6 (`classifyLinesViaBlame`), §5.9 (job handler pattern), §6.2 (`pr_snapshot`, `pr_final`), §9, §10 A8, §10 D5, §10 E3.
- 03 §3.6 (rejection funnel and the `pr_snapshot` / `pr_final` definitions).
- 04 §3.2 (`fact_pr_snapshot`, `fact_pr_final` DDL; T04's version is what exists), §3.2b (`fact_pr.ai_share_landed`, `ai_share_peak`).
- 07 §1 (lines, ignore patterns), §2.2 (M10–M14), §2.3 (PR AI share).
- 02 D37, D39.

## Context
- **Lines** (07 §1.2): added lines in a diff, excluding files matched by git-ai's ignore patterns (`defaultIgnorePatterns()` from `@gitai/compat`).
- **AI line**: a line whose origin (found by `git blame -M -C` at the head) is covered by an AI session in the origin commit's note. Lines whose origin commit has a note but no AI range are human. Lines whose origin commit has no note are untracked (never human, D10). `classifyLinesViaBlame` from `@gitai/worker` `attribution` (T24) does all of this.
- **Snapshot** of PR head H: net diff `merge_base(base, H)..H`. Count AI lines per session, plus human and untracked lines.
- **Peak** per session = the maximum `ai_lines` for that session across all snapshots of the PR.
- **Landed** per session: lines the merge actually added to the base branch, `base_before..merge_commit_sha`, classified by blame at `merge_commit_sha`. `base_before` is the base tip just before the merge: first parent for a merge commit, the parent for a squash commit, and the `pushes.before_sha` of the merge push for a rebase (09 §10 D5). Blame attributes lines to their origin commit (the PR's commits for merge commits, the squash commit's reconciled note for squash, the rewritten commits for rebase).
- **Rejected** per session = `max(0, peak − landed)`. A PR closed without merging lands 0, so rejected = peak.
- Funnel stages 1 (gross agent output, churn; D39) and 2 (committed unedited) are computed in Cube from `fact_checkpoint` and `fact_committed` (T35). This task only provides stage 3 data, and the PR AI shares.
- `fact_pr` (copied by T30 from Postgres) needs `ai_share_landed`, `ai_share_peak`, `landed_lines`, `landed_ai_lines`. Postgres `pull_requests` has no such columns, so this task adds them (migration `3401`) and keeps them updated; T30 copies them (09 §10 E3).
- Mirrors: get the mirror only through `ensureFresh(ctx, repo_id, need_sha, max_age_ms)` from `@gitai/worker` `mirrors` (T23, 09 §10 D7); it fetches every `refs/pull/*/head` and throws an `AppError` of kind `not_found` if the SHA is still missing.

## You own
- `server/packages/worker/src/jobs/pr_snapshot.ts`, `server/packages/worker/src/jobs/pr_final.ts` (replace T05 stubs; each exports `handler`) and the unit test `server/packages/worker/src/jobs/pr_funnel.test.ts`
- `server/migrations/postgres/3401_pr_ai_share.sql`
- `server/migrations/clickhouse/3401_funnel_views.sql`
- `tests/e2e/test_T34_funnel.py`, fixtures `tests/fixtures/github/pull_request/t34_*.json` (add-only)

## Interfaces you provide
- Job `pr_snapshot {pr_id, head_sha}` (dedupe `snap:{pr_id}:{head_sha}`) → rows in `gitai.fact_pr_snapshot`.
- Job `pr_final {pr_id}` (dedupe `final:{pr_id}`) → rows in `gitai.fact_pr_final`; updates `pull_requests.ai_share_landed`, `ai_share_peak`, `landed_lines`, `landed_ai_lines`.
- Public function for T32: `export function snapshot(stores: Stores, mirror: Mirror, pr: PullRequestRow, head_sha: string): Promise<SnapshotCounts>` in `jobs/pr_snapshot.ts` (the core of step 3, without the idempotency check and insert). `PullRequestRow` is `Selectable<Database["pull_requests"]>` from the generated schema types (09 §10.8 TS3); `SnapshotCounts` is `{ sessions: { session_key: string; agent: string; model: string; ai_lines: number }[]; human_lines: number; untracked_lines: number }`, defined and exported here. It logs one pino `info` line with `blame_ms`, `diff_ms` and `classify_ms` (durations measured with `performance.now()`) so T32 can report which step dominates.
- Postgres migration `3401_pr_ai_share.sql` (09 §10 A8):
  ```sql
  ALTER TABLE pull_requests ADD COLUMN IF NOT EXISTS ai_share_landed real NULL,
                            ADD COLUMN IF NOT EXISTS ai_share_peak real NULL,
                            ADD COLUMN IF NOT EXISTS landed_lines int NULL,
                            ADD COLUMN IF NOT EXISTS landed_ai_lines int NULL;
  ```
- ClickHouse migration `3401_funnel_views.sql`: view `gitai.v_pr_review_rejection` (one row per PR and session):
  ```sql
  CREATE OR REPLACE VIEW gitai.v_pr_review_rejection AS
  SELECT org_id, repo_id, pr_id, outcome, merge_method, closed_at, session_key, agent, model,
         peak_ai_lines, landed_ai_lines, rejected_ai_lines
  FROM gitai.fact_pr_final FINAL
  WHERE session_key != '';
  ```
  M14 = `sum(rejected_ai_lines) / sum(peak_ai_lines)` over this view.

Row conventions (both tables):
- One row per AI session with `session_key`, `agent`, `model`, AI counts.
- One extra row with `session_key = ''`, `agent = ''`, `model = ''` that carries `human_lines` and `untracked_lines` (snapshot) or `landed_human_lines` (final). Its AI counts are 0.

## Interfaces you consume
- `classifyLinesViaBlame(stores, mirror, rev, files)` (09 §5.6) → `ClassifiedLine[]` (`{ path, line, origin }`, `origin.kind` is `"ai"`, `"human"` or `"untracked"`).
- `ensureFresh` (T23); `Mirror.mergeBase`, `Mirror.netAddedLines(base, head, ignore)`, `Mirror.commitInfo` from `@gitai/gitops` (09 §5.5).
- `pull_requests` (`base_ref`, `head_sha`, `merge_commit_sha`, `merge_method` set by T33, `state`, `closed_at`, `merged_at`), `pushes` (for rebase `base_before`).
- `ch.insertRows` and `ch.exec` from `@gitai/core` (09 §5.1), `db.withOrg`.
- If T24 isn't merged, unit-test against a fake `classify` function with the same signature (passed to the pure aggregation functions as a parameter).

## Steps
1. **Tests first.** Write the vitest unit tests and the e2e file from "Tests to write"; run them and confirm they fail against the stubs.
2. **Migrations.** Add the two files in "Interfaces you provide". Run `task migrate`; confirm `\d pull_requests` shows the new columns and `SHOW CREATE TABLE gitai.v_pr_review_rejection` works.
3. **`pr_snapshot` job:**
   1. Load the PR. If the PR doesn't exist → `{ kind: "fail", reason: "pr not found" }`. Get the mirror: `ensureFresh(ctx, repo_id, head_sha, 60_000)`; an `AppError` of kind `not_found` → `{ kind: "retry", after_ms: 60_000, reason: "head unavailable" }`; when `ctx.attempt >= 5`, `{ kind: "fail", reason: "head unavailable" }`.
   2. `base = await mirror.mergeBase("refs/heads/<base_ref>", head_sha)`.
   3. `files = await mirror.netAddedLines(base, head_sha, defaultIgnorePatterns())`.
   4. `origins = await classifyLinesViaBlame(stores, mirror, head_sha, files)`.
   5. Aggregate: per `session_key` (AI) count lines; separately count `human` and `untracked` origins. Steps 3.2–3.5 are the body of the public `snapshot` function.
   6. Idempotency: run `SELECT count() FROM gitai.fact_pr_snapshot WHERE org_id={org} AND pr_id={pr} AND head_sha={sha}`; if > 0, return `{ kind: "done" }` without inserting (never use `ALTER TABLE … DELETE`); the count comes back as a string (UInt64, 09 §5.0), so compare it as `!== "0"`. Otherwise insert the rows with `ch.insertRows` and `snapshot_at = stores.clock.now()`.
   7. Return `{ kind: "done" }`.
4. **`pr_final` job:**
   1. Load the PR. If `state = 'open'` (reopened, 09 §10 G29): if `SELECT count() FROM gitai.fact_pr_final WHERE org_id={org} AND pr_id={pr}` > 0, run `DELETE FROM gitai.fact_pr_final WHERE org_id={org} AND pr_id={pr}` (lightweight delete); set `pull_requests.ai_share_landed`, `ai_share_peak`, `landed_lines`, `landed_ai_lines` to NULL where any is not NULL; return `{ kind: "done" }`. The next close recomputes everything (FUN-008).
   2. **Peak:** `SELECT session_key, any(agent), any(model), max(ai_lines) FROM gitai.fact_pr_snapshot WHERE org_id={org} AND pr_id={pr} AND session_key != '' GROUP BY session_key`. If the PR has no snapshots at all (for example created and merged before the stack existed), call `snapshot` for the PR's last head (`pull_requests.head_sha`) and insert its rows first, then read the peak.
   3. **Landed:**
      - `state = 'closed'` (not merged) → landed = 0 for every session, `landed_human_lines = 0`.
      - `state = 'merged'`: `merge_method IS NULL` (T33 hasn't run) → `{ kind: "retry", after_ms: 60_000, reason: "merge_method not set" }`; when `ctx.attempt >= 30`, `{ kind: "fail", reason: "merge_method not set" }`. Determine `base_before`: `merge` → first parent of `merge_commit_sha`; `squash` → its single parent; `rebase` → `pushes.before_sha` where `after_sha = merge_commit_sha` on the default branch (missing → `{ kind: "retry", after_ms: 60_000, reason: "merge push not recorded" }`; when `ctx.attempt >= 10`, `{ kind: "fail", reason: "merge push not recorded" }`).
      - `files = await mirror.netAddedLines(base_before, merge_commit_sha, ignore)` (`ignore = defaultIgnorePatterns()`); `origins = await classifyLinesViaBlame(stores, mirror, merge_commit_sha, files)`; count per session, plus human and untracked.
   4. **Rejected** per session: `max(0, peak − landed)`. Sessions that appear only in landed (not in any snapshot) get `peak = landed`.
   5. Insert rows into `fact_pr_final` with `outcome` = `merged` or `closed`, `merge_method`, `closed_at`, `computed_at = stores.clock.now()`. The table is `ReplacingMergeTree(computed_at) ORDER BY (org_id, pr_id, session_key)`, so re-running replaces rows; always insert the full set.
   6. Update Postgres `pull_requests`: `landed_lines` = Σ landed (AI + human + untracked), `landed_ai_lines` = Σ landed AI, `ai_share_landed = landed_ai_lines / NULLIF(landed AI + landed human, 0)` (untracked lines excluded, 07 M01), `ai_share_peak = Σ peak AI / NULLIF(AI + human lines of the last snapshot, 0)`. Closed unmerged → `ai_share_landed = NULL`. Compute the sums in TypeScript over small integers (line counts fit in 2^53; ClickHouse `UInt64` values read back as strings are converted with `toSafeInt`); `real` columns come back as `number`.
   7. Return `{ kind: "done" }`.
5. **Logging.** One pino `info` per job through `ctx.log` (already carries `org_id` and `job_id`): `pr_id`, `head_sha` or `outcome`, session count, total AI, human and untracked lines, `duration_ms`.

## Rules and edge cases
- Use `netAddedLines` (merge-base diff), never "sum over PR commits": a line added in commit 1 and deleted in commit 2 must not count.
- Binary files and files matched by ignore patterns are skipped by `netAddedLines`.
- Renamed or moved code is handled by blame `-M -C`; don't add rename logic.
- A PR whose head can't be fetched (force-pushed away and garbage-collected) → `{ kind: "fail", reason: "head unavailable" }` for that snapshot; `pr_final` still runs using existing snapshots.
- Never write per-person columns; these tables have none (D41).
- Both jobs are idempotent: a snapshot is skipped if present, and `pr_final` replaces its rows with identical values.

## Tests to write
Unit (`pnpm --filter @gitai/worker exec vitest run src/jobs/pr_funnel.test.ts`), with a fake `classify` function (case names are unchanged):
- `aggregate_counts`: origins `[ai s1 ×3, ai s2 ×2, human ×4, untracked ×1]` → rows: s1=3, s2=2, `''` row human=4 untracked=1.
- `rejected_never_negative`: peak s1=10, landed s1=12 → rejected 0, peak reported 12.
- `closed_unmerged`: peak s1=50 → landed 0, rejected 50, `ai_share_landed = NULL`.
- `ai_share_excludes_untracked`: landed AI 70, human 30, untracked 10 → `ai_share_landed = 0.7`, `landed_lines = 110`.

E2E (`tests/e2e/test_T34_funnel.py`). Setup: `dev = dev_user("alice@acme.test")`, repo `acme/alpha` (merge commits) or `acme/beta` (squash).
- `test_T34_funnel_merge_commit` (`acme/alpha`):
  1. On branch `feat`, `fake_agent` (session `S1`) writes **100 AI lines** to `src/gen.py`; commit 1; push branch and `refs/pull/11/head`; post `t34_opened.json` (PR 11). Wait for the snapshot at head 1: `ai_lines = 100` for `S1`.
  2. The developer deletes **30** of those lines by hand; commit 2; push; post `t34_synchronize.json`. Wait for the snapshot at head 2: `S1 = 70`.
  3. Merge with `git merge --no-ff` in a platform clone, push `main`, post push + `t34_closed_merged.json`.
  4. Expect in `fact_pr_final FINAL` for PR 11, session `S1`: `peak_ai_lines = 100`, `landed_ai_lines = 70`, `rejected_ai_lines = 30`, `outcome = 'merged'`, `merge_method = 'merge'`.
  5. `v_pr_review_rejection` sum gives M14 = 30/100 = 0.30. `pull_requests.ai_share_landed = 1.0` (only AI lines landed).
- `test_T34_funnel_squash` (`acme/beta`): same scenario with `git merge --squash`; same expected numbers (landed 70 via the squash commit's reconciled note).
- `test_T34_reopen_clears_final` (FUN-008): PR 12 as below, closed, then the `reopened` fixture → no `fact_pr_final` rows for it and its four PR share columns NULL; close it again → rows recomputed. Run the reopen twice → no error, nothing changes the second time.
- `test_T34_closed_unmerged`: PR 12 with 50 AI lines (session `S2`), closed without merge → `peak 50, landed 0, rejected 50, outcome 'closed'`, `ai_share_landed` NULL.
- `test_T34_mixed_human`: AI writes 20 lines, developer adds 5 human lines in another file → snapshot `S1=20`, `''` row `human_lines=5`; after merge `ai_share_landed = 20/25 = 0.8`.
- `test_T34_untracked_lines`: a PR containing one commit made without git-ai (10 lines) → the snapshot's `''` row has `untracked_lines = 10`.
- `test_T34_idempotent`: re-enqueue `pr_final` and `pr_snapshot` for PR 11 → row counts and values unchanged (`SELECT count() … FINAL`).

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `task migrate` applies both `3401` files on an empty database and on one that already has `0401`, and again with no error.
- [ ] `pnpm --filter @gitai/worker exec vitest run src/jobs/pr_funnel.test.ts` exits 0.
- [ ] `task test:e2e -- -k T34` exits 0 (all seven tests with the exact numbers above).
- [ ] `ch_query("SELECT sum(rejected_ai_lines)/sum(peak_ai_lines) FROM gitai.v_pr_review_rejection WHERE pr_id = :pr11")` returns `0.3`.
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, `task test`).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs; its Evidence block is the real, unedited output of the Definition-of-done commands run on a committed tree (never retyped).

## Out of scope
- Stages 0–2 and churn metrics (Cube, T35). Line survival (Phase 2).
- Copying `pull_requests.ai_share_*`, `landed_lines`, `landed_ai_lines` to `fact_pr` (T30 does it via `updated_at`).
- Dashboards (T37).

## Hand-off notes
- T30 copies the new `pull_requests` columns `ai_share_landed`, `ai_share_peak`, `landed_lines`, `landed_ai_lines` into `fact_pr` (09 §10 E3; T30's migration `3001` adds `landed_lines` and `landed_ai_lines` there).
- T35 builds M14 on `gitai.v_pr_review_rejection` and PR AI-share bands on `fact_pr.ai_share_landed`.
- T32 benchmarks `pr_snapshot` through the public `snapshot` function and reads its `blame_ms`, `diff_ms`, `classify_ms` log fields.
- SPECS FUN-009 defines `ai_share_landed` as landed AI ÷ landed lines; this task follows 07 M01 and excludes untracked lines from the denominator (07 is the metric contract, D40). Ask the integrator to align FUN-009's wording.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- `ensureFresh` (T23) is assumed to be `ensureFresh(ctx: JobCtx, repo_id: Uuid, need_sha: string | null, max_age_ms: number): Promise<Mirror>`; T23 wins if it differs.
- The `blame_ms`, `diff_ms`, `classify_ms` log fields are this task's choice to serve T32's "which step dominated" requirement (the Rust-era text used `tracing` spans, which 09 does not define in TypeScript). If T24's `classifyLinesViaBlame` already exposes its own timing, reuse it rather than duplicating.

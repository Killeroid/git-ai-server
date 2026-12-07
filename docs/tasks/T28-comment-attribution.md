# T28 — Review comment line attribution

> Incorporates 09 §10 amendments: A1, D4, D7, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M4 |
| Wave | 8 |
| Size | M |
| Depends on | T24, T25 |
| Blocks | T32 |
| Implements | ATT-025, ATT-026, NFR-004 (partly: comment-attribution cost behind the PR snapshot target) |
| Branch | `task/T28-comment-attribution` |

**Goal:** fill `target_origin_commit`, `target_kind` and `target_session_key` on every `pr_review_comments` row by blaming the commented line and classifying its origin commit.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/worker exec vitest run src/jobs/comment_attribution.test.ts` and `task test:e2e -- -k T28` exit 0.

## Goal
For every pull-request review comment, record whether the line the reviewer commented on was written by AI, by a human, or is untracked, and which AI session wrote it. This feeds 07 M24 ("comments on AI vs human lines") and F16. When done, each `pr_review_comments` row has `target_origin_commit`, `target_kind` and `target_session_key` filled in by the `comment_attribution` job.

## Read first
- SPECS.md §11: ATT-025, ATT-026.
- 09 §5.0, §5.5 (`Mirror.blame`, `mergeBase`, `fetch`), §5.6 (`classifyLinesViaBlame`, `ClassifiedLine`), §5.9 (job handler pattern), §6.2 (`comment_attribution`), §9, §10 D4 (comment id is a number, the GitHub id), §10 D7 (`mirrors.ensureFresh`), TS1 to TS9.
- 03 §3.3 paragraph "Commenting on AI lines".
- 04 §1.4 (`pr_review_comments` DDL); T04's version of the table is authoritative for column names (for example `github_created_at`, not `created_at`).
- 07 M24.

## Context
- A GitHub review comment carries `commit_id` (the commit the comment applies to), `path`, `line` (line in the new version; `null` when the comment is outdated), `original_line` (a line in `original_commit_id`; T25 stores `original_commit_id` too), and `side` (`RIGHT` = new version, `LEFT` = old/base version). Multi-line comments also have `start_line`; we attribute only the last line (`line`).
- T25 stores these fields in `pr_review_comments(org_id, github_comment_id, pr_id, …, path, commit_id, line, original_line, side, in_reply_to, …, github_created_at, target_origin_commit, target_kind, target_session_key)` and enqueues `comment_attribution {comment_id}` where `comment_id` is the GitHub comment id as a `number` (09 §10 D4). T26 enqueues the same job for backfilled comments.
- The origin of a line is found with `git blame -M -C --porcelain` at the commented revision. Then the origin commit's note decides AI (with session), human, or untracked. `classifyLinesViaBlame(stores, mirror, rev, files)` (`@gitai/worker` `attribution`) does both steps and returns `ClassifiedLine[]` (`{ path, line, origin: LineOrigin }`).
- `target_kind` values (CHECK constraint in T04): `ai`, `human`, `untracked`, `unknown`.
- Mirrors: get the repo's mirror only through `mirrors.ensureFresh(ctx, repo_id, need_sha, max_age_ms)` (T23, 09 §10 D7). It fetches heads, tags and every `refs/pull/*/head`, and throws `AppError` of kind `not_found` when `need_sha` is still missing after a fetch.

## You own
- `server/packages/worker/src/jobs/comment_attribution.ts` (replace T05 stub; keep `export const handler: JobHandler`)
- `server/packages/worker/src/jobs/comment_attribution.test.ts` (unit tests with a temp git repo and a fake classifier; see "TypeScript notes and open questions")
- `tests/e2e/test_T28_comment_attribution.py`, fixtures `tests/fixtures/github/pull_request_review_comment/t28_*.json` (add-only)

## Interfaces you provide
- Job `comment_attribution`, payload `{"comment_id": <github_comment_id as number>}` (zod-parsed), dedupe `cattr:{comment_id}`.
- Writes on `pr_review_comments`: `target_origin_commit text NULL`, `target_kind`, `target_session_key text NULL` (and `updated_at` via trigger, so T30 copies it to `fact_pr_review_comment`).

## Interfaces you consume
- `classifyLinesViaBlame` (09 §5.6), `Mirror.blame`, `Mirror.mergeBase` (09 §5.5), `mirrors.ensureFresh` (T23).
- `pull_requests` (`repo_id`, `number`, `base_ref`), `repos`.
- Before T24 lands, test with a fake classifier function that has the same signature as `classifyLinesViaBlame`.

## Steps
1. Write the unit tests and the e2e test from "Tests to write" first; run them and confirm they fail because the stub returns `{ kind: "fail", reason: "not implemented" }`.
2. Load the comment row by `(org_id, github_comment_id)`. Missing → `{ kind: "retry", after_ms: 30000, reason: "comment row not committed yet" }`; when `ctx.attempt >= 5`, return `{ kind: "fail", reason: "comment not found" }`.
3. Load its PR and repo.
4. Decide the revision and line:
   - `side = 'RIGHT'` or `side IS NULL`, and `line IS NOT NULL` → `rev = commit_id`, `n = line`.
   - `side = 'LEFT'` and `line IS NOT NULL` → the comment is on the base version: `rev = await mirror.mergeBase("refs/heads/<base_ref>", commit_id)`, `n = line`.
   - `line IS NULL` and both `original_line` and `original_commit_id` are set (outdated comment) → `rev = original_commit_id`, `n = original_line` (`original_line` is a line number in that commit, so never blame it at `commit_id`).
   - `line IS NULL` and `original_line` or `original_commit_id` is NULL (file-level comment) → set `target_kind = 'unknown'`, the other two columns `NULL`, return `{ kind: "done" }`.
5. Get the mirror with `ensureFresh(ctx, repo_id, commit_id, 600_000)`. `not_found` → `{ kind: "retry", after_ms: 120000, reason }`; when `ctx.attempt >= 3`, write `unknown` and return `{ kind: "done" }`.
6. Check that the path exists at `rev` (`mirror.git(["cat-file", "-e", `${rev}:${path}`])` exits 0; `rev` and `path` come from the database and are validated by gitops before use); if not, write `unknown` and return `{ kind: "done" }`.
7. Call `mirror.blame(rev, path, [n])` to get the origin commit (one line, cheap). Then call `classifyLinesViaBlame(stores, mirror, rev, [{ path, lines: [n] }])` and take the single result's `origin`. Do not change T24's function.
   - `origin.kind === "ai"` → `target_kind='ai'`, `target_session_key=origin.session_key`.
   - `human` → `human`; `untracked` → `untracked`.
   - `target_origin_commit` = the blamed origin commit from the `blame` call.
8. `UPDATE pr_review_comments SET target_origin_commit=$1, target_kind=$2, target_session_key=$3 WHERE org_id=$4 AND github_comment_id=$5`. Return `Done`.
9. Re-attribution after a late note: if the result in step 7 is `Untracked` and the comment's `github_created_at` is less than 48 h before `ctx.stores.clock.now()`, write the interim `untracked` value and return `{ kind: "retry", after_ms: 14_400_000, reason: "origin commit untracked; re-checking" }`. When `ctx.attempt >= 9`, return `{ kind: "done" }` instead (the default `max_attempts` is 10, 09 §6.1). Older comments keep the final value.
10. Log one `info` line per run on the job logger (`ctx.log`, which already carries `org_id` and `job_id`) with `comment_id`, `target_kind`, `duration_ms`.

## Rules and edge cases
- Blame a single line; never blame the whole file.
- Binary files: `git blame` fails → `unknown`.
- Deleted-line comments (`LEFT`) attribute the line in the base version: a reviewer asking "why was this removed" is commenting on whoever wrote the original line.
- Replies (`in_reply_to` not null) are attributed the same way; they point at the same line.
- Idempotent: the update writes the same values on a re-run.
- Never store comment bodies anywhere new and never log them; this task reads only line metadata.

## Tests to write
Unit (`pnpm --filter @gitai/worker exec vitest run src/jobs/comment_attribution.test.ts`), with a temp git repo (created through `node:child_process` argument arrays) and a fake classifier injected into the handler's run function:
- `right_side_uses_commit_id`: side RIGHT, line 5 → classifier called with `rev = commit_id`, lines `[5]`.
- `left_side_uses_merge_base`: side LEFT → `rev` = merge base of base branch and `commit_id`.
- `outdated_uses_original_commit` (ATT-025): `line = null`, `original_line = 4`, `original_commit_id = C0` → classifier called with `rev = C0`, lines `[4]`.
- `file_level_is_unknown`: `line = null`, `original_line = null` → `unknown`, classifier not called.
- `missing_path_is_unknown`.
- `untracked_recent_retries`: classifier returns `untracked`, comment 1 h old → row is `untracked` and outcome is `retry`; with `attempt = 9` → `done`.

E2E (`tests/e2e/test_T28_comment_attribution.py`), repo `acme/alpha`:
1. `test_T28_ai_human_unknown`: `fake_agent` (session `S1`) writes 20 AI lines to `src/a.py` (lines 1–20); the developer hand-writes 10 lines in `src/b.py`; commit, push branch and `refs/pull/21/head`; post the PR-opened fixture. Then:
   - post `t28_comment_ai.json` (path `src/a.py`, line 7, side RIGHT, `commit_id` = head) → wait → row has `target_kind='ai'`, `target_session_key` = `S1`'s key, `target_origin_commit` = the commit;
   - post `t28_comment_human.json` (path `src/b.py`, line 3) → `human`;
   - post `t28_comment_outdated.json` (`line: null`, `original_line: 4`, `original_commit_id` = the first pushed head, where line 4 of `src/a.py` is AI) → `ai` with session `S1`.
   - post `t28_comment_file_level.json` (`line: null`, `original_line: null`) → `unknown`.
2. `test_T28_untracked_then_ai`: a commit by a developer whose daemon is stopped (note not uploaded yet); comment on its line → `untracked`; start the daemon, wait for the note, advance `clock` 4 h → the row becomes `ai`.
3. `test_T28_idempotent`: re-enqueue the AI comment's job → same values.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `pnpm --filter @gitai/worker exec vitest run src/jobs/comment_attribution.test.ts` exits 0.
- [ ] `task test:e2e -- -k T28` exits 0.
- [ ] In the e2e run, `pg_query("select target_kind, count(*) from pr_review_comments group by 1")` shows `ai`, `human` and `unknown` rows matching the fixtures.
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, `task test`).
- [ ] Hand-off notes filled in; the PR's Evidence block is the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
- Classifying review feedback text (later phase).
- Copying the result to ClickHouse (T30).

## Hand-off notes
- Outdated comments are blamed at `original_commit_id` (stored by T25's migration `2501`). SPECS ATT-025 said `commit_id`; that is the wrong revision for `original_line`, and the SPECS owner should correct it. If `original_commit_id` is not in the mirror (force-pushed away and GC'd), the existing path-missing rule writes `unknown`.
- T30 copies `target_kind` and `target_session_key` into `fact_pr_review_comment` and fills `agent` and `model` by joining `note_sessions` on `target_origin_commit` + `target_session_key` (09 §10 E3).

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- **Unit tests that touch a temp git repo and a test database row.** 09 §8.1 says unit tests (`src/**/*.test.ts`) use no network and no database. The Rust unit tests here needed a `pr_review_comments` row. Suggested default: keep the file name above but put the database-dependent cases (`right_side_uses_commit_id`, `left_side_uses_merge_base`, `outdated_uses_original_commit`, `file_level_is_unknown`, `missing_path_is_unknown`, `untracked_recent_retries`) in `server/packages/worker/test/comment_attribution.int.test.ts` (run by `task test:integration`) with the same case names; the DoD command then becomes `pnpm --filter @gitai/worker exec vitest run test/comment_attribution.int.test.ts`. Decide with T05's project layout.
- **Injecting the classifier.** Tests substitute the classifier, so the handler's body is a function `attributeComment(ctx, payload, deps: { classify: typeof classifyLinesViaBlame })` that `handler.run` calls with the real one. This is the only seam; do not add other parameters.
- **`Mirror` surface.** `mirror.git(args)` and `mergeBase` are used; `git` is not in 09 §5.5 (it comes from 09 §10 D7 and the Rust T07). Suggested default: T07's TypeScript port exports it.

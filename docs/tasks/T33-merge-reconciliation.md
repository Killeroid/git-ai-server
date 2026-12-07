# T33 — Merge reconciliation (`reconcile_merge`, `reconcile_sync`)

> Incorporates 09 §10 amendments: A1, A4, B2, D5, D7, G28, G29, G33, G36, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M5 |
| Wave | 8 |
| Size | L |
| Depends on | T14, T23, T24, T25 |
| Blocks | T34 |
| Implements | REC-001 (partly: T25 enqueues; this task handles the job), NOT-018, NFR-017 (partly: process timeout, isolated `HOME`, throwaway clone; network and CPU/memory limits are T42), REC-002, REC-003, REC-004, REC-005, REC-006, REC-007, REC-008 (partly: network and CPU/memory limits come from T42), REC-009, REC-010 (partly: T14 stores the `server_reconcile` version), REC-012, REC-013, REC-014, REC-015, REC-016, REC-017, REC-018, REC-020, REC-021 (partly: the re-run after a late note; T24's `note_arrived` enqueues it), ATT-003 (partly: writes `pr_landed_commits`), ATT-021 (partly: squash and rebase notes), REC-019 (partly: squash and rebase notes), REC-011 (partly: writes the `server_reconcile` notes), FUN-001 (partly: enqueues `pr_snapshot` after a sync) |
| Branch | `task/T33-merge-reconciliation` |

**Goal:** after a squash or rebase merge (and after a PR rebase), run the stock pinned git-ai CLI headlessly in a sandbox so it writes and uploads notes for the commits GitHub created; record `merge_method` and `pr_landed_commits`.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/worker exec vitest run reconcile` (unit and integration files whose path contains `reconcile`) and `task test:e2e -- -k T33` exit 0.

## Goal
When a pull request is squash- or rebase-merged in the GitHub web UI, GitHub creates new commits on the default branch that no developer machine ever sees, so they have no git-ai note. This task makes the worker run the **stock, pinned git-ai CLI headlessly** (`git-ai ci local merge` / `git-ai ci local sync`) in a sandbox, so the CLI's own rewrite logic writes the notes for those new commits and uploads them to our server. The CLI runs as a subprocess of the Node worker through `GitAiRunner` (09 §5.4, TS2); nothing of its logic is ported. When done, `git-ai blame` on the default branch (in a fresh clone that reads notes from the server) attributes the same lines to the same AI sessions as on the PR head, for merge, squash and rebase merges. We never reimplement the rewrite logic (D7).

## Read first
- SPECS.md §12: REC-002 to REC-020.
- 09 §5.1 (`Stores`, `Clock`), §5.3 (`notes`), §5.4 (`GitAiRunner`, `RunSpec`, `RunOutput`), §5.5 (`Mirror`), §5.9 (job handler pattern), §6.1–§6.2 (job API, `reconcile_*`, `pr_snapshot`, `pr_final` rows), §7 (`GITAI_BIN`, `GITAI_SERVICE_API_KEY`, `MIRROR_ROOT`, `PUBLIC_BASE_URL`), §8, §9, §10 B2, §10 D5, §10 D7.
- 03 §3.4 (diagram `arch-05-merge-reconciliation` and its notes), §3.5 (tracking states), §4 (sandbox bullet).
- 05 §0 F3 (ci inputs and flow) and F7 (merge commits get no note), 05 §5 (notes upload).
- 02 D7, D9, D27, D36, D38.

## Context
**What the CLI does (verified in upstream source at the commit pinned when this task was written; PIN1 re-checked the changes up to v1.7.7, none touch this code):**
- Command parsing: `src/commands/ci_handlers.rs:184-382`. Help text with every flag: `ci_handlers.rs:400-430`.
- `git-ai ci local merge`: required `--merge-commit-sha <sha> --base-ref <ref> --head-ref <ref> --head-sha <sha> --base-sha <sha>`; optional `--fork-clone-url <url>`, `--skip-fetch-notes`, `--skip-fetch-base`, `--skip-fetch-fork-notes`, `--skip-fetch`, `--skip-push` (`ci_handlers.rs:220-268`).
- `git-ai ci local sync`: required `--previous-head-sha <sha> --head-sha <sha>`, and `--base-ref <ref>` (or `--base-sha` as fallback); optional `--base-sha`, `--previous-base-sha`, `--previous-head-fetch-remote <name-or-url>` (alias `--remote`), `--skip-fetch-notes`, `--skip-fetch-sync-refs`, `--skip-fetch`, `--skip-push` (`ci_handlers.rs:305-380`).
- It runs in the **current directory**, which must be a git repo whose remote is named **`origin`** (hard-coded, `src/ci/ci_context.rs:122,248,379`). It needs the head commits present locally.
- Merge classification (`ci_context.rs:105-357`): if the merge commit already has a note → `AlreadyExists`; merge commit with 2+ parents → `SkippedSimpleMerge` (nothing written; the PR's original commits keep their notes) unless `--fork-clone-url` is given (then imports fork notes → `ForkNotesPreserved`); merge sha == head sha → `SkippedFastForward`; otherwise rebase (per-commit notes) or squash (one merged note) → `AuthorshipRewritten`; nothing to carry over → `NoAuthorshipAvailable`.
- The process prints exactly one result line (`ci_handlers.rs:7-43`), prefixed `Local CI (merge): ` or `Local CI (sync): `:
  | stdout text after the prefix | Result |
  |---|---|
  | `authorship rewritten successfully` | `AuthorshipRewritten` (merge) |
  | `authorship already exists` | `AlreadyExists` |
  | `skipped simple merge (authorship preserved)` | `SkippedSimpleMerge` |
  | `fork notes preserved` | `ForkNotesPreserved` |
  | `skipped fast-forward merge` | `SkippedFastForward` |
  | `authorship rewritten successfully for N rebased commits` | `SyncAuthorshipRewritten{N}` |
  | `skipped non-rebase PR sync` | `SkippedNonRebaseSync` |
  | `skipped PR sync with existing authorship` | `SkippedExistingSyncNotes` |
  | `no AI authorship to track (pre-git-ai commits or human-only code)` | `NoAuthorshipAvailable` |
  The Result column names are upstream's Rust enum variants; in TypeScript they are the `CiResult` kinds listed under "Interfaces you provide" (snake_case). Exit code is 0 on success, 1 on error (message on stderr).
- With `notes_backend.kind = "http"`, notes are written to the local notes DB under `$HOME/.git-ai/` and uploaded **asynchronously by the git-ai daemon** (`src/git/notes_api.rs:21-39, 517-537`), to `POST {api_base_url}/worker/notes/upload`. There is **no git push of notes** in http mode. `git-ai ci` starts the daemon itself.
- `git-ai await [--timeout <seconds>]` (`src/commands/await.rs`) blocks until the daemon reports all metrics and notes flushed, or the timeout passes (default 30 s). `git-ai daemon shutdown` stops the daemon (`src/commands/daemon.rs:46`).
- Config file: `$HOME/.git-ai/config.json` (`src/config.rs:1536`). Keys used here: `api_base_url` (string), `notes_backend` (`{"kind": "http"}`; `src/config.rs:27-60`), `disable_auto_updates` (bool), `disable_version_checks` (bool). For `api_base_url` the file wins over `GIT_AI_API_BASE_URL`; for the API key the env var `GIT_AI_API_KEY` wins. The daemon is per `HOME`, so an isolated `HOME` gives an isolated daemon.
- `git-ai ci` emits no metrics. % AI for the new commits comes from `attribution_fact` (T24) once the notes arrive (D37, REC-019).
- The worker key has no `metrics:write` (09 §10 B2, G14), and this task must not add it. Run git-ai in the sandbox with metrics upload disabled (09 §10 G14): find the config key or env var that turns off metrics/telemetry upload in the pinned CLI's `src/config.rs` and set it in the sandbox `config.json` (step 4.4) or env (step 4.5); record which one in hand-off notes. If the pinned CLI has no such switch, record that too: any metrics or log upload then gets 403, which is harmless because the daemon is shut down and its `HOME` deleted at the end of every job, so nothing retries. Notes are the only data the sandbox delivers, and only through the CLI's normal upload path with the service key (NOT-018); never write `notes` tables directly from this task.

**Server side:**
- The worker's service key `GITAI_SERVICE_API_KEY` holds scopes `notes:read`, `notes:write`, `notes:reconcile` (T12 creates or updates its `api_keys` row at api startup, 09 §10 B2). T14 stores a note uploaded by a principal with `notes:reconcile` as a `note_versions` row with `source = 'server_reconcile'` and, when `repo_commits.created_by_platform = true`, keeps that version current even if a later client version arrives (D9). This task must set `created_by_platform = true` **before** running the CLI.
- When a note arrives, T14 enqueues `note_arrived {commit_sha}`; T24 handles it (tracking → `tracked`, enqueue `attribution_fact`, and `jobs.wake(db, org, "note:<sha>", now)`).
- GitHub's `pull_request` payload does not say which merge method was used. This task derives it and writes `pull_requests.merge_method` (09 §10 D5; T25 leaves it NULL).
- Mirrors: get the mirror only through `ensureFresh(ctx, repo_id, need_sha, max_age_ms)` from `@gitai/worker` `mirrors` (T23, 09 §10 D7). The mirror already fetches `+refs/heads/*`, `+refs/tags/*` and `+refs/pull/*/head`; `ensureFresh` throws an `AppError` of kind `not_found` if `need_sha` is still missing after a fetch.

## You own
- `server/packages/worker/src/jobs/reconcile_merge.ts` (replace T05's stub; export `handler`)
- `server/packages/worker/src/jobs/reconcile_sync.ts` (replace T05's stub; export `handler`)
- `server/packages/worker/src/reconcile/` (new directory: `index.ts`, `sandbox.ts`, `outcome.ts`, `pending.ts`) and its tests (`src/reconcile/*.test.ts` unit, `test/reconcile.int.test.ts` integration); add `export * from "./reconcile/index.js";` to `server/packages/worker/src/index.ts` (registration line, 09 §10 A4)
- `tests/e2e/test_T33_reconcile.py`
- `tests/fixtures/github/pull_request/t33_*.json`, `tests/fixtures/github/push/t33_*.json` (add-only)

## Interfaces you provide
- Job `reconcile_merge`, payload `{"pr_id": "<uuid>"}`, dedupe `rmerge:{pr_id}`.
- Job `reconcile_sync`, payload `{"pr_id": "<uuid>", "previous_head_sha": "<sha>", "head_sha": "<sha>"}`, dedupe `rsync:{pr_id}:{head_sha}`.
- Side effects:
  - `pull_requests.merge_method` ∈ `merge`, `squash`, `rebase` (set by `reconcile_merge`).
  - `pr_landed_commits(pr_id, commit_sha)` rows: the PR's own commits for `merge`; the squash commit for `squash`; the rewritten commits for `rebase`.
  - `repo_commits.created_by_platform = true` for squash and rebase output commits (insert the row with `landed=false`, `tracking='pending'` if T24 hasn't inserted it yet; never overwrite `landed`).
  - Notes for new commits arrive on the server through the CLI daemon.
  - Enqueues `pr_final {pr_id}` (dedupe `final:{pr_id}`) after `reconcile_merge` finishes, and `pr_snapshot {pr_id, head_sha}` (dedupe `snap:{pr_id}:{head_sha}`) after `reconcile_sync` finishes.
- Public helper (for tests and T34): `export function parseCiResult(stdout: string): CiResult | null` in `reconcile/outcome.ts`, where `CiResult` is the discriminated union for the Context table (09 §5.0): `{ kind: "authorship_rewritten" }`, `{ kind: "already_exists" }`, `{ kind: "skipped_simple_merge" }`, `{ kind: "fork_notes_preserved" }`, `{ kind: "skipped_fast_forward" }`, `{ kind: "sync_authorship_rewritten"; n: number }`, `{ kind: "skipped_non_rebase_sync" }`, `{ kind: "skipped_existing_sync_notes" }`, `{ kind: "no_authorship_available" }`.

## Interfaces you consume
- `Stores`, `JobCtx`, `JobOutcome` (09 §5.1, §6.1, §10 A2) and `jobs.enqueue` from `@gitai/core`, `db.withOrg`.
- `notes.hasNote(tx, org, sha)` from `@gitai/core` (09 §5.3, called inside `db.withOrg`), with `org` = the PR's repo org; it reads through `note_for_commit`, so source notes uploaded under another org count (09 §10 G36 item 9). Notes the sandbox uploads with the bootstrap service key are stored under the repo's org (G36 item 7).
- `ensureFresh` from `@gitai/worker` `mirrors` (T23); `Mirror` from `@gitai/gitops` (`fetch`, `commitInfo`, `revListNew`, `mergeBase`, `isAncestor`, `worktreeClone`) (09 §5.5).
- `GitAiRunner.run(spec: RunSpec)` from `@gitai/compat` (09 §5.4): `RunSpec { cwd, home, env, args, timeout_ms }`; the runner clears the environment and adds `PATH`, `HOME`, `GIT_TERMINAL_PROMPT=0`, `LANG=C.UTF-8`, `SSL_CERT_FILE` itself, so this task passes only `home` and the extra `env` pairs. Never build a shell string; `args` is an array.
- `ctx.github.installationToken(..)` and `ctx.github.cloneUrl(..)` (09 §5.7) for fork clone URLs.
- Postgres rows: `pull_requests` (`base_ref`, `head_ref`, `head_sha`, `merge_commit_sha`, `head_repo_full_name`, `number`, `repo_id`, `state`, `merged_at`), `pr_commits`, `pushes` (`before_sha`, `after_sha`, `ref`), `repos` (`default_branch`, `full_name`, installation), `repo_commits`.
- If a dependency isn't merged yet, fake it in unit tests: a `FakeRunner` (implements `CiRunner`) that returns canned `RunOutput`, and a temp-dir git repo instead of a mirror.

## Steps
1. **Tests first.** Write the unit tests from "Tests to write" (they need only temp repos and `FakeRunner`; those that need Postgres go in the integration file) and the e2e file; run them and confirm they fail against the stubs.
2. **Module layout.** Create `reconcile/index.ts` with `export * from "./sandbox.js"; export * from "./outcome.js"; export * from "./pending.js";`. Put the shared flow in `index.ts` as `export async function runCi(ctx: JobCtx, runner: CiRunner, sandbox: Sandbox, args: string[]): Promise<CiResult>` (throws `ReconcileError` for an unrecognised or failed run), where `CiRunner` is `interface CiRunner { run(spec: RunSpec): Promise<RunOutput> }`, implemented by `GitAiRunner` and by the test `FakeRunner` (a second implementation, so the interface is justified, 09 AGENTS §6). `ReconcileError` is this package's own error class (09 §9 item 3). The git-ai subprocess count is bounded by the worker's semaphore (09 §5.4, `WORKER_CONCURRENCY`); do not add a second queue.
3. **`outcome.ts`.** Implement `CiResult` and `parseCiResult`. Match on the text after `"Local CI (merge): "` or `"Local CI (sync): "`, using the Context table. For `sync_authorship_rewritten`, parse N from `"authorship rewritten successfully for N rebased commits"`. Unknown text → `null` (treated as an error).
4. **`sandbox.ts`.** `export class Sandbox { readonly root: string; readonly home: string; readonly repo: string; static create(ctx: JobCtx, mirror: Mirror): Promise<Sandbox>; cleanup(): Promise<void> }`:
   1. `root = path.resolve(ctx.mirrors_root, "..", "sandboxes", ctx.job.id)` (that is `{MIRROR_ROOT}/../sandboxes/{job_id}`); delete it if it exists, then create `root/home` and `root/repo` (all with `node:fs/promises`).
   2. `mirror.worktreeClone(root/repo, repo.url_normalized)`: a throwaway clone whose remote is named **`origin`** and whose URL is the repo's canonical URL from `repos.url_normalized` (no token), so git-ai reports the same `repo_url` developers do and the server resolves it through `url_key`. Never pass the mirror path as `origin_url`: git-ai would report a filesystem path as `repo_url`. The objects come from the mirror (T07 fetches them from the mirror path); the sandbox never pushes (`--skip-push`) and never runs git commands with the mirror as working directory. Because `origin` is not fetchable without a token, fetch from the mirror path in step 5.
   3. In the clone run (through `node:child_process` `execFile` with an argument array, never a shell string) `git config user.name "git-ai-teams"` and `git config user.email "reconcile@gitai.invalid"`.
   4. Write `root/home/.git-ai/config.json` (create the directory) with exactly:
      ```json
      {"api_base_url": "<PUBLIC_BASE_URL>", "notes_backend": {"kind": "http"},
       "disable_auto_updates": true, "disable_version_checks": true}
      ```
      The sandbox reaches the api at `PUBLIC_BASE_URL` (HTTPS, as the stock CLI requires). On Azure that goes through Application Gateway; the firewall allow-list includes the deployment's own public host for this (09 §10 G39 item 12). Notes it uploads with the bootstrap key are stored and archived (`raw/{org_id}/notes/…`) under the repo's org, which the api finds from the commit's `repo_commits` row (09 §10 G36 item 7, G39 item 7).
   5. Environment for every git-ai call: the effective environment is empty plus only `HOME=root/home`, `GIT_AI_API_KEY=<GITAI_SERVICE_API_KEY>`, `GIT_TERMINAL_PROMPT=0`, `PATH` (inherited), `LANG=C.UTF-8`, and `SSL_CERT_FILE` if set. `GitAiRunner` produces all of these except `GIT_AI_API_KEY` from `RunSpec.home`; this task passes `home = root/home` and `env = [["GIT_AI_API_KEY", <key>]]` (plus the metrics-disable variable if one exists, step 4.5 of this list and Context).
   6. `cleanup()` removes `root` (`fs.rm(root, { recursive: true, force: true })`) after the job, in a `finally` block, on success and failure. Keep it only when `APP_ENV=test` and the job failed (for debugging), and log the path.
5. **Make sure every commit is present.** In both jobs, before creating the sandbox: `ensureFresh(ctx, repo_id, <the sha the job needs: merge_commit_sha or head_sha>, 60_000)`. In the sandbox clone, run `git fetch <mirror path> "+refs/pull/<N>/head:refs/remotes/origin/pull/<N>/head" "+refs/heads/<base_ref>:refs/remotes/origin/<base_ref>"` (fetch from the mirror path, not from `origin`). Verify `git cat-file -e <sha>^{commit}` for `merge_commit_sha`, `head_sha` and `base_sha`. An `AppError` of kind `not_found` or a missing sha → `{ kind: "retry", after_ms: 60_000, reason: "commit missing in mirror" }`; when `ctx.attempt >= 5`, `{ kind: "fail", reason: "commit missing in mirror" }`.
6. **`pending.ts`: gate on source notes (03 §3.4).** `export async function sourceStatus(ctx: JobCtx, pr_id: Uuid): Promise<SourceStatus>` loads `pr_commits` for the PR and, for each sha, `notes.hasNote` (inside `db.withOrg`); the classification itself is a pure function `classifySources(rows)` so it is unit-testable without a database:
   - note exists → tracked; else the commit's `repo_commits.tracking` (`bot` counts as tracked-without-note, `untracked` as untracked; anything else, or no row, as pending).
   - Return `{ kind: "all_untracked" }`, `{ kind: "any_pending"; first_pending_sha: string }`, or `{ kind: "ready" }` (all tracked, or a mix of tracked, bot and untracked).
7. **`reconcile_merge` job**, payload `{pr_id}`:
   1. Load the PR. If `state != 'merged'` or `merge_commit_sha IS NULL` → `{ kind: "done" }` (log and do nothing).
   2. Make sure every commit is present (step 5). Read `CommitInfo` of `merge_commit_sha` (`mirror.commitInfo`).
   3. **Find `base_before`** (the default-branch tip just before the merge): the `pushes` row with `ref = 'refs/heads/' || default_branch` and `after_sha = merge_commit_sha`; use its `before_sha`. If none exists yet, `{ kind: "retry", after_ms: 60_000, reason: "merge push not recorded" }`; when `ctx.attempt >= 10`, `{ kind: "fail", reason: "merge push not recorded" }`.
   4. **Derive merge method and new commits:**
      - parents ≥ 2 → `merge`; no new commits; `pr_landed_commits` = the PR's `pr_commits`.
      - `merge_commit_sha == pr head sha` → fast-forward, recorded as `rebase` with no new commits; `pr_landed_commits` = `pr_commits`.
      - else `new = await mirror.revListNew(merge_commit_sha, [base_before])` (oldest first). `len == 1` → `squash`; `len > 1` → `rebase`.
      Write `pull_requests.merge_method`, `pr_landed_commits` (upsert), and for `new` commits upsert `repo_commits(... created_by_platform = true ...)` in **one transaction** (`db.withOrg`). After it commits, enqueue `attribution_fact` with payload `{ repo_id, commit_sha: sha }` and dedupe key `attr:{repo_id}:{sha}` through `jobs.enqueue(stores.pg, org, ..., stores.clock.now())` for every `pr_landed_commits` sha (the dedupe key makes repeats no-ops) so T24 fills `fact_landed_attribution.pr_id`.
   5. If `merge` and the PR is not from a fork → skip the CLI entirely; go to step 7.9. (The CLI would return `SkippedSimpleMerge`; the full-ancestry landed scan in T24 lands the PR's commits, D36.)
   6. **Gate on source notes** (step 6): `all_untracked` → skip the CLI, go to step 7.9 (the new commits stay `pending` and T24's sweep makes them `untracked` after `untracked_grace_hours`, never `human`). `any_pending` and `!ctx.deadline_passed` → `{ kind: "park", waiting_on: "note:<first_pending_sha>", deadline: <pr.merged_at> + untracked_grace_hours }` (a `Date`). On wake, the job re-runs from step 7.1 and may park on the next pending sha with the same deadline. `any_pending` with `deadline_passed` → treat pending as untracked and continue.
   7. **Run the CLI** in the sandbox through `GitAiRunner.run` (`cwd = root/repo`, `timeout_ms = 600_000`, args as an array, never a shell string):
      ```
      git-ai ci local merge --merge-commit-sha <merge_commit_sha> --base-ref <base_ref> --head-ref <head_ref>
        --head-sha <pr head sha> --base-sha <base_before> --skip-push [--fork-clone-url <url>]
      ```
      Add `--fork-clone-url <ctx.github.cloneUrl(head_repo_full_name, token)>` only when `head_repo_full_name` differs from the base repo's full name. Do **not** pass `--skip-fetch-notes` (a missing `refs/notes/ai` on `origin` is treated as "not found" by the CLI; on the http backend it also reads source notes from our server).
      - Log the invocation at `info` through `ctx.log` (pino): `GITAI_BIN` path and the argument list, with any URL containing `x-access-token` redacted before logging (never log `GIT_AI_API_KEY`).
      - `status !== 0` or `timed_out` → `{ kind: "retry", after_ms: 300_000, reason }`; when `ctx.attempt >= 3`, `{ kind: "fail", reason }` with the last 2 KB of stderr.
      - Parse stdout with `parseCiResult`. `null` → `{ kind: "fail", reason: "unrecognised ci output" }`.
   8. **Wait for upload and verify.** If the result is `authorship_rewritten` or `fork_notes_preserved`:
      1. Run `git-ai await --timeout 120` in the sandbox (same env).
      2. Poll `notes.hasNote` for every commit in `new` every 3 s for up to 120 s (a real-time wait inside the job, `await` on a timer; allowed because this waits for an external daemon, not for the injected clock; with `FakeRunner` tests inject the poll interval).
      3. All present → continue. Missing after 120 s → `{ kind: "retry", after_ms: 120_000, reason: "notes not uploaded" }` (the whole job re-runs; `already_exists` on a re-run is fine). When `ctx.attempt >= 3`, `{ kind: "fail", reason: "notes not uploaded: <shas>" }`, which raises the failed-job alert.
      For `no_authorship_available`, `already_exists`, `skipped_simple_merge`, `skipped_fast_forward` there is nothing to verify.
      **Late-note re-runs** (REC-021, 09 §10 G28): T24 re-queues this job when a source commit's first note arrives after reconciliation. If the result is `already_exists` and some source commit's first `note_versions.created_at` is later than the newest `server_reconcile` version of the commits in `new`, log `late_note_not_applied` at `warn` with `pr_id` and complete; the PR keeps its earlier attribution. Before falling back to that, make the re-run not see its earlier note (09 §10 G33 item 6, D62): run it in a fresh sandbox without a local notes ref, so the CLI writes the note again and uploads it as a new `server_reconcile` version, which wins under D9. Check in the pinned source where the `authorship already exists` check reads the note; if it reads it from the server, record the location in hand-off notes for the I4 integrator (contract change for T14) and keep the logging fallback (SPECS VQ9).
   9. Always (a `finally` block), before returning `{ kind: "done" }`: run `git-ai daemon shutdown` in the sandbox (ignore errors), clean up the sandbox, and `jobs.enqueue(..., { kind: "pr_final", payload: { pr_id }, dedupe_key: "final:" + pr_id }, now)`.
8. **`reconcile_sync` job**, payload `{pr_id, previous_head_sha, head_sha}`:
   1. Load the PR; if `state != 'open'` → `{ kind: "done" }`.
   2. Make sure every commit is present (step 5, with `need_sha = head_sha`). If `previous_head_sha` isn't in the mirror (`git cat-file -e` fails) → log `previous head unavailable`, enqueue `pr_snapshot {pr_id, head_sha}`, return `{ kind: "done" }`.
   2a. **Ordinary push** (REC-018 AC2, 09 §10 G29): if `await mirror.isAncestor(previous_head_sha, head_sha)`, the head only moved forward and there is nothing to rewrite: enqueue `pr_snapshot {pr_id, head_sha}` and return `{ kind: "done" }` without a sandbox, the CLI or the note gate.
   3. Gate on source notes for the **previous** head's commits (`mirror.revListNew(previous_head_sha, [await mirror.mergeBase(previous_head_sha, "refs/heads/<base_ref>")])`) using the rules in step 6; park on `note:<sha>` the same way, deadline = the time the job was first created + `untracked_grace_hours`.
   4. Run (logged as in step 7.7):
      ```
      git-ai ci local sync --previous-head-sha <previous_head_sha> --head-sha <head_sha>
        --base-ref <base_ref> --base-sha <sha of refs/heads/<base_ref> in the mirror> --skip-push
      ```
   5. `sync_authorship_rewritten` → `git-ai await --timeout 120`, then verify notes for the PR's new commits (`mirror.revListNew(head_sha, [await mirror.mergeBase(head_sha, base)])`) as in step 7.8. Other results → nothing to verify.
   6. Shut down the daemon, clean up, `enqueue `pr_snapshot {pr_id, head_sha}`, return `{ kind: "done" }`.
9. **Logging.** One `info` log per job through `ctx.log` (pino child, already carries `org_id` and `job_id`) with `pr_id`, `merge_method`, `ci_result`, `new_commits`, `duration_ms`. Never log the API key or tokens.

## Rules and edge cases
- Never port or re-implement the CLI's rewrite logic (D7). If the CLI behaves unexpectedly, record it in hand-off notes.
- Never push to GitHub. Always pass `--skip-push`.
- Idempotency: a second run of `reconcile_merge` for the same PR must leave the same rows and must not create new note versions (the CLI returns `AlreadyExists`; T14 ignores identical content).
- A PR merged before any of its commits had notes (git-ai not installed) → `all_untracked` → no CLI run; the new commit becomes `untracked` through T24, never `human` (D10).
- Concurrency: two jobs for the same repo may run at once; each has its own sandbox and `HOME`, so daemons don't collide.
- Large PRs: the 10-minute CLI timeout is a hard limit; record the timeout in the job's `last_error`.
- The sandbox must not have network access except to the api and GitHub in production, and runs under the worker pod's CPU and memory limits (Kubernetes NetworkPolicy and resource limits, T42). Locally, no extra steps.

## Tests to write
Unit and integration (`pnpm --filter @gitai/worker exec vitest run reconcile`; unit files `src/reconcile/*.test.ts`, integration file `test/reconcile.int.test.ts` for the cases that need Postgres: `landed_commits_enqueue_attribution_fact`; the rest need only temp git repos and `FakeRunner`). Case names are unchanged:
- `parse_ci_result_all_variants`: each stdout line from the Context table (with both prefixes) maps to the right variant; `"…for 3 rebased commits"` → `{ kind: "sync_authorship_rewritten", n: 3 }`; garbage → `null`.
- `merge_method_detection`: temp-dir repos built by the test: (a) `git merge --no-ff` → `merge`; (b) `git merge --squash` + commit → `squash`; (c) cherry-pick 3 commits onto base → `rebase` with 3 new commits; (d) fast-forward → `rebase` with 0 new commits.
- `config_json_written`: the sandbox's `config.json`, parsed with `JSON.parse`, deep-equals the expected JSON.
- `env_is_minimal`: the effective environment of the git-ai process contains only `HOME`, `GIT_AI_API_KEY`, `GIT_TERMINAL_PROMPT`, `PATH`, `LANG` (+ `SSL_CERT_FILE` when set). Prove it by running a real `GitAiRunner` against a tiny stub executable that prints its environment, with the `RunSpec` the job builds; and assert that the `RunSpec` itself carries only `home` under `root` and `env = [["GIT_AI_API_KEY", key]]`.
- `pending_gate`: with fake note lookups: all notes → `ready`; one missing and `tracking='pending'` → `any_pending`; all missing and `untracked` → `all_untracked`; `bot` without note → counts as tracked.
- `merge_args_complete`: `FakeRunner` captures args for a squash → contains `--merge-commit-sha`, `--base-ref`, `--head-ref`, `--head-sha`, `--base-sha` and `--skip-push`.
- `fork_pr_passes_fork_clone_url`: `head_repo_full_name` differs from the base repo → args contain `--fork-clone-url`.
- `timeout_retries` (NFR-017): `FakeRunner` returns `timed_out = true` → `{ kind: "retry" }`, not `done`.
- `sandbox_origin_is_repo_url` (REC-008): after `Sandbox.create`, `git remote get-url origin` in `root/repo` prints `repos.url_normalized`, not the mirror path, and contains no `x-access-token`.
- `sandbox_env_is_isolated` (NFR-017): the effective environment (measured as in `env_is_minimal`) has exactly the keys `HOME`, `GIT_AI_API_KEY`, `GIT_TERMINAL_PROMPT`, `PATH`, `LANG` (plus `SSL_CERT_FILE` when set), and `HOME` is under `root`.
- `landed_commits_enqueue_attribution_fact`: a squash merge → one `attribution_fact` job per `pr_landed_commits` sha; running the job again adds none.
- `sandbox_removed_and_mirror_unchanged`: after a successful run with `FakeRunner`, `root` no longer exists and `git for-each-ref` in the mirror prints the same output as before the run.

E2E (`tests/e2e/test_T33_reconcile.py`, compose stack, real pinned git-ai). Common setup for each test: `dev = dev_user("alice@acme.test")`; `bare_remote("acme/<repo>")`; on a branch, `fake_agent` writes **40 AI lines** in `src/app.py` (commit 1), then the developer hand-writes **10 lines** in `src/util.py` (commit 2); push the branch and also push it to `refs/pull/7/head`; post fixture `pull_request/t33_opened.json` (number 7). Then simulate GitHub's merge in a separate "platform" clone that has **no git-ai** (fresh `HOME` without git-ai hooks), push the result to `main`, post `push/t33_main_push.json` (before and after filled in) and `pull_request/t33_closed_merged.json` (`merge_commit_sha` filled in). Wait for `reconcile_merge` and `pr_final` to reach `done`.
- `test_T33_squash_keeps_attribution` (repo `acme/beta`, `git merge --squash`): in a fresh `dev_user("bob@acme.test")` clone, `git-ai blame src/app.py` on `main` shows the 40 lines attributed to Alice's session; `src/util.py` shows human. `pull_requests.merge_method = 'squash'`; `pr_landed_commits` holds only the squash commit; `repo_commits.created_by_platform = true` for the squash commit; the latest `note_versions` row for it has `source = 'server_reconcile'`; a `raw_batches` row of kind notes exists for the upload (NOT-018); a `pr_final` job with dedupe `final:<pr_id>` exists.
- `test_T33_rebase_keeps_attribution` (repo `acme/gamma`, rebase onto an updated `main` that has one extra unrelated commit): 2 new commits; each has a server note; blame matches as above; `merge_method = 'rebase'`.
- `test_T33_merge_commit_noop` (repo `acme/alpha`, `git merge --no-ff`): no CLI run is logged (`ci_result` absent), `merge_method = 'merge'`, `pr_landed_commits` = the 2 PR commits, the merge commit has no note, and blame on `main` still shows the 40 AI lines.
- `test_T33_late_note_wakes_job`: as the squash test, but Alice's daemon is stopped before commit 1's note uploads. The job parks (`status='parked'`, `waiting_on='note:<sha1>'`, deadline 24 h after `merged_at`). Restart Alice's daemon → the note uploads → the job completes and the squash commit gets a note.
- `test_T33_deadline_passed`: as the late-note test, but advance `clock` 25 h and run `sweep` instead of restarting the daemon → the job is re-queued with `deadline_passed = true` and completes without parking again.
- `test_T33_all_untracked`: commits made by a developer **without** git-ai; the job completes without running the CLI; after advancing `clock` by 25 h and running `sweep`, the squash commit is `untracked` and no `fact_landed_attribution` row for it has `origin_kind = 'human'`.
- `test_T33_late_note_after_deadline_reruns` (REC-021): as the late-note test, but advance `clock` 25 h and run `sweep` so the job completes with the commits treated as untracked (squash commit ends `untracked`); then advance `clock` 10 days and restart Alice's daemon → the notes upload, `reconcile_merge` runs again, the squash commit gets a `server_reconcile` note and becomes `tracked`, and blame on `main` shows the 40 AI lines.
- `test_T33_idempotent`: re-enqueue `reconcile_merge` for the squash PR; the `note_versions` count for the squash commit is unchanged.
- `test_T33_sync_ordinary_push` (REC-018): push one more commit on top of the PR head and post `synchronize` → `reconcile_sync` completes without creating a sandbox (no `ci_result` in its log) and a `pr_snapshot` for the new head is queued, even though the new commit's note has not uploaded yet.
- `test_T33_sync_after_rebase`: PR rebased (force-push new head to `refs/pull/7/head`, post the `pull_request` `synchronize` fixture); `reconcile_sync` runs and the new head commits have server notes; a `pr_snapshot` job for the new head is enqueued.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `pnpm --filter @gitai/worker exec vitest run reconcile` exits 0 (with `task stack:stores` running).
- [ ] `task test:e2e -- -k T33` exits 0 (all ten e2e tests).
- [ ] In the squash e2e, `pg_query("select source from note_versions where commit_sha=:squash order by version desc limit 1")` returns `server_reconcile`.
- [ ] Running the squash scenario twice gives identical `pr_landed_commits`, `merge_method` and note version counts.
- [ ] No sandbox directories remain under `{MIRROR_ROOT}/../sandboxes/` after successful jobs.
- [ ] The worker log of the e2e run contains no `gai_` key and no `x-access-token` string (grep it).
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, `task test`).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs; its Evidence block is the real, unedited output of the Definition-of-done commands run on a committed tree (never retyped).

## Out of scope
- Computing attribution facts (T24) and PR funnel numbers (T34).
- GitLab, Bitbucket, Azure DevOps (P2).
- Running git-ai's `ci github run` (we use `ci local` only).
- Network policies and resource limits for the sandbox (T42).

## Hand-off notes
- Report the one-line `export * from "./reconcile/index.js";` addition to `worker/src/index.ts`.
- Contract dependency on T14 and T12: notes uploaded with the service key (scope `notes:reconcile`) must be stored with `source = 'server_reconcile'`; if that isn't in place, the squash e2e assertion on `source` fails. Raise it with the integrator.
- `merge_method` is written here, not by T25.
- `base_before` relies on the `pushes` row for the merge push (T25). If GitHub delivers `pull_request.closed` long before the `push`, the job retries for up to 10 minutes.
- Park deadline: this task uses `merged_at + untracked_grace_hours`, so re-parking after a wake never extends the deadline. SPECS REC-003 says `now + untracked_grace_hours`; both give 24 h on the first park. Ask the integrator to align REC-003 with this.
- Record the VQ9 result: whether a re-run of `ci local merge` can replace its earlier server note, and how.
- Record whether `git-ai await` alone was sufficient for uploads to complete, or whether polling was needed (this closes the UNVERIFIED item in 05 F3).

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- Sandbox and security rules are unchanged and carry over as written: throwaway clone through `Mirror.worktreeClone`, remote `origin` with the canonical URL (no token), isolated `HOME`, `--skip-push` always, 10-minute `timeout_ms`, env cleared by `GitAiRunner`, argument arrays only (never a shell string), sandbox removed in a `finally`, worker key never logged.
- 09 §5.4's `RunSpec.env` is `[string, string][]` and `GitAiRunner` builds `PATH`, `HOME`, `GIT_TERMINAL_PROMPT`, `LANG`, `SSL_CERT_FILE` itself. The Rust-era text listed all six variables as the task's own; here the task passes only `home` and the extra pairs, and the "minimal env" tests assert the effective environment of the process. No contract change.
- `new GitAiRunner({ bin })` needs `GITAI_BIN` from `Config`. 09 §5.1 says `Config` holds every §7 env var but does not fix property spelling. Decided (09 §5.1): lower-case env names (`config.gitai_bin`, `config.gitai_service_api_key`, `config.public_base_url`).
- `ensureFresh` (T23): CONFIRMED against T23's converted file (2026-12-02): `ensureFresh(ctx: JobCtx, repo_id: Uuid, need_sha: string | null, max_age_ms: number): Promise<Mirror>`, throwing `AppError` of kind `not_found` when the SHA is still missing after a fetch.
- Polling for note upload (step 7.8) waits on an external daemon in wall-clock time, not on the injected clock; this is not a use of `new Date()` (09 §9 item 3). Tests inject a short poll interval and `FakeRunner`.

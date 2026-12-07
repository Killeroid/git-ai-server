# T32 — Performance benchmark on the largest repo

> Incorporates 09 §10 amendments: A1, D7, F5, G34, G36, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M4 (acceptance item; runs after T34 exists) |
| Wave | 10 |
| Size | S |
| Depends on | T24, T28, T34 |
| Blocks | none (checkpoint I4 uses the result) |
| Implements | ATT-031, NFR-004 (partly: measures and reports `pr_snapshot` p95; meeting the target is on T24, T28 and T34) |
| Branch | `task/T32-benchmark` |

**Goal:** a compiled benchmark script (Node.js) that runs the real git-heavy job code on a mirror of the deploying organisation's largest repo and writes a p50/p95/max report checked against fixed thresholds.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/worker exec vitest run src/bin/gitai-bench.test.ts test/gitai_bench.int.test.ts` exits 0 and a report for the largest repo is committed under `tests/bench/results/`.

## Goal
Prove that the git-heavy jobs (`git blame -M -C`, diffs, rev-list) are fast enough on the deploying organisation's largest repository before committing to the MVP schedule (03 §3.7, 06 M4). When done, a benchmark script runs the real job functions against a mirror of the largest repo with synthetic notes, writes a results report, and the numbers are checked against the thresholds below.

## Read first
- SPECS.md §11: ATT-031; §22: NFR-004.
- 03 §3.6, §3.7 (jobs being measured), §6 (scale).
- 06 M4 acceptance, last bullet ("benchmark … if `pr_snapshot` p95 exceeds 5 minutes, raise it before M6").
- 09 §5.5, §5.6, §5.9, §6.1 (`JobCtx`, `JobHandler`), §6.2, §7 (`MIRROR_ROOT`), §9, §10 F5.
- T24, T28, T34 task files, section "Interfaces you provide".

## Context
- Thresholds (p95 per operation, on one worker pod, 4 vCPU, warm mirror on SSD):
  | Operation | Threshold | Source |
  |---|---|---|
  | `pr_snapshot` for one PR | ≤ 300 s | 06 M4, SPECS NFR-004 |
  | `attribution_fact` for one commit | ≤ 10 s | target for this plan |
  | `landed_scan` for a push of 100 commits (excluding `attribution_fact`) | ≤ 60 s | target |
  | `comment_attribution` for one comment | ≤ 15 s | target |
  Only the `pr_snapshot` threshold is a hard gate; the others are reported, and any miss goes in the hand-off notes.
- Notes: the target repo has no git-ai notes yet. Blame cost doesn't depend on notes, but classification does a lookup per origin commit, so insert synthetic notes for 30% of commits (random AI ranges over 20–60% of each commit's added lines) to make lookups realistic.
- Picking the largest repo: list the org's repos via the GitHub API (`GET /orgs/{org}/repos?per_page=100`, field `size` in KB) and take the top 3 by `size`. For each, after mirroring, record `git count-objects -vH` (`size-pack`), `git rev-list --count HEAD`, and `git ls-files | wc -l`. Benchmark the one with the most commits × files; report all three.
- Results go to the report file; the integrator copies them into 02 at checkpoint I4 (09 §10 F5). Build tasks never edit `docs/` (09 §2).

## You own
- `server/packages/worker/src/bin/gitai-bench.ts` (new standalone script; compiled by `tsc -b` to `server/packages/worker/dist/bin/gitai-bench.js`, so no `package.json` edit is needed; it is not registered as a `bin` and not part of the runtime image's commands) and its tests `server/packages/worker/src/bin/gitai-bench.test.ts` (unit) and `server/packages/worker/test/gitai_bench.int.test.ts` (integration)
- `tests/bench/README.md`, `tests/bench/run.sh`, `tests/bench/results/` (reports, add-only)

## Interfaces you provide
- Script `gitai-bench` (`node server/packages/worker/dist/bin/gitai-bench.js`; in dev `pnpm --filter @gitai/worker exec tsx src/bin/gitai-bench.ts`) with a CLI parsed by `commander` (09 §1):
  ```
  gitai-bench --repo-url <clone url> --repo-id <uuid> --mirror-root <dir> --bench-org-id <uuid>
              [--synthetic-note-ratio 0.3] [--prs 50] [--commits 1000] [--comments 200]
              [--seed 42] [--offline] [--keep] --out tests/bench/results/<yyyy-mm-dd>-<repo>.md
  ```
  It uses the database and ClickHouse from the usual env (09 §7) and writes everything under `--bench-org-id`, so nothing mixes with real data.
- Report format (Markdown): repo stats table; per-operation table with `n`, `p50`, `p95`, `max` (seconds), threshold, pass or fail; machine description (`nproc`, memory, disk type).

## Interfaces you consume
- `snapshot(stores, mirror, pr, head_sha)` exported from `@gitai/worker` `jobs/pr_snapshot.ts` (T34 provides this public function; 09 §5.6 for the attribution functions it uses).
- The `landed_scan`, `attribution_fact` and `comment_attribution` job handlers (T24, T28): build a `JobCtx` (09 §6.1) for the bench org and call `handler.run(ctx, payload)` directly, not through the queue, so time is measured precisely.
- `Mirror` from `@gitai/gitops` (09 §5.5), `defaultIgnorePatterns` from `@gitai/compat` (09 §5.4).
- If a function you need isn't public, ask its owner in hand-off notes rather than copying code.

## Steps
1. Write `percentile_math`, `refuses_real_org` and `bench_smoke` (see "Tests to write") first; confirm they fail.
2. **Prepare the dataset (inside the binary):**
   1. Mirror the repo (`Mirror.openOrClone`, then `mirror.fetch` `+refs/heads/*:refs/heads/*` and `+refs/pull/*/head:refs/pull/*/head`).
   1a. Create the temporary bench org: insert an `orgs` row with id `--bench-org-id`, slug `bench-<first 8 hex of the id>`, `is_default = false`, `directory_source = 'manual'` (09 §10 G36 item 19). Every later write runs inside `db.withOrg(stores, benchOrgId, ...)` so row-level security applies.
   2. Insert `repos` and the last `--commits` default-branch commits into `repo_commits` (`landed=true`, using `mirror.firstParentChain` order) under the bench org id. The repo row uses a synthetic `external_id` (`bench-<uuid>`) and `url_key` so it can't collide with the deployment-wide keys of a real repo (G36 item 11).
   3. For a seeded random 30% of those commits, build a synthetic note: take the commit's `mirror.addedLines`, pick contiguous ranges covering 20–60% of them, assign session key `s_bench<NN>` (10 sessions), and insert into `notes`, `note_sessions`, `note_ranges` directly (bypass the API).
   4. Choose `--prs` PRs: the largest merged PRs of the last 6 months by `additions` (GitHub API `GET /repos/{o}/{r}/pulls?state=closed&per_page=100`, then `GET /pulls/{n}` for `additions`). Insert `pull_requests` rows with `base_ref` and head SHA. With `--offline`, read PRs from the local repo's `refs/pull/*/head` instead.
   5. Choose `--comments` review comments from those PRs (`GET /repos/{o}/{r}/pulls/{n}/comments`), insert `pr_review_comments` rows. With `--offline`, generate comments on random added lines.
3. **Measure** with `performance.now()` (a monotonic duration clock; `new Date()` and `Date.now()` stay forbidden, 09 §9 item 3) around each awaited call, after one untimed warm-up `pr_snapshot`:
   - `landed_scan` over the commit list in batches of 100 (attribution excluded).
   - `attribution_fact` for 200 random commits from the list.
   - `pr_snapshot` for each chosen PR at its final head.
   - `comment_attribution` for each chosen comment.
   Record pino timing fields (`blame_ms`, `diff_ms`, `classify_ms`) for blame, diff and classification inside `pr_snapshot` (T34 emits them from `snapshot`; the bench reads them through a `JobCtx.log` child logger that collects the lines in memory).
4. **Compute** p50/p95/max per operation (nearest-rank percentile) and write the report.
5. **Clean up**: delete the bench org's Postgres rows and ClickHouse rows (`ALTER TABLE … DELETE WHERE org_id = <bench>` is acceptable here), then the deployment-level `person_emails` rows the run created (they have no `org_id`; record their emails during the run and delete exactly those), then the `orgs` row, unless `--keep` is passed.
6. **`tests/bench/run.sh`**: builds the compiled output (`pnpm --filter @gitai/worker build`, which runs `tsc -b`) and runs `node server/packages/worker/dist/bin/gitai-bench.js` with the env from `deploy/compose/.env`, writing the report path to stdout. A real run never uses `tsx`.
7. **Run it** on a machine matching the production worker size (4 vCPU, 16 GB, SSD) against the chosen repo. Commit the report to `tests/bench/results/`.

## Rules and edge cases
- Use the compiled `dist/` output (never `tsx`) for the real run.
- Never write to a real org: the binary requires `--bench-org-id <uuid>` and refuses to run (exit code 2, message `bench org id must not be an existing org`) if that id already exists in `orgs` (which includes `ORG_ID`, the default org). All benchmark rows use the bench org id.
- GitHub tokens: use a read-only token from env `GITHUB_BENCH_TOKEN` (benchmark only; not a service setting); never print or log it.
- Re-running with the same `--seed` produces the same dataset.

## Tests to write
- `percentile_math` (`pnpm --filter @gitai/worker exec vitest run src/bin/gitai-bench.test.ts -t percentile_math`): p95 of `[1..100]` (integers 1 to 100 inclusive) = 95; of `[5]` = 5.
- `bench_smoke` (`pnpm --filter @gitai/worker exec vitest run test/gitai_bench.int.test.ts -t bench_smoke`, needs `task stack:stores`): runs the whole flow against a generated local repo (200 commits, 5 PRs created with `git` in a temp dir, `--offline --prs 5 --commits 200 --comments 10`) and asserts the report file contains four operation rows and that no row with the bench org id remains afterwards.
- `refuses_real_org` (same integration file): `--bench-org-id` equal to `ORG_ID`, or to any other existing org id → exit code 2 (run the compiled script or `tsx` as a child process with an argument array and assert the exit code and message).

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `pnpm --filter @gitai/worker exec vitest run src/bin/gitai-bench.test.ts test/gitai_bench.int.test.ts` exits 0.
- [ ] A report exists in `tests/bench/results/` for the largest repo, with all four operations and pass or fail per threshold.
- [ ] `pr_snapshot` p95 ≤ 300 s, or the hand-off notes say clearly that it failed, by how much, and which step dominated (blame vs diff vs classification, from the pino timing fields).
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, `task test`).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs; its Evidence block is the real, unedited output of the Definition-of-done commands run on a committed tree (never retyped).

## Out of scope
- Optimising the jobs (owners do it if the benchmark fails).
- Load-testing the ingest API (T44).
- Editing `docs/02-decisions.md` (the integrator copies the result, 09 §10 F5).

## Hand-off notes
- For the integrator at I4: copy repo, date and p50/p95 per operation into 02 under the M4 benchmark item (09 §10 F5).
- If `pr_snapshot` fails the threshold, likely fixes are: limit blame to files with AI-relevant origins, cache blame per (rev, path), or raise worker CPU. Record which step dominated.
- Ownership: `tests/bench/` isn't listed in 09 §2; ask the integrator to add it (owner T32). `GITHUB_BENCH_TOKEN` isn't in 09 §7 because only the benchmark uses it.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- The Rust-era deliverable was a release-mode binary. In this edition the harness is a Node script compiled by `tsc -b`; Node has no release or debug mode, so "release" means "run the compiled `dist/` output, not `tsx`". Thresholds are unchanged. Event-loop effects (the job code awaits native and subprocess calls, 09 §10.8 TS8) are part of what is measured.
- The `tracing` spans in step 3 become pino timing fields emitted by T34's `snapshot`; 09 does not define their names. Suggested default: `blame_ms`, `diff_ms`, `classify_ms` on one `info` line per `snapshot` call. T34 owns emitting them; if it does not, report the split as unavailable in the hand-off.

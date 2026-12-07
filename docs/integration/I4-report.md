# I4 report: reconciliation and funnel

Checkpoint I4 (docs/tasks/I4-reconciliation-funnel.md), branch `integration/I4`, run by one integrator agent on a Mac (Docker, `STACK_ID=i4`). Tests ran inside the `e2e-runner` container against the compose test stack (`task stack:test`, `APP_ENV=test`, mock GitHub, bare remotes under `/remotes`, the stock git-ai CLI at the pinned commit). Nothing was built; no server, web, fixture or config file changed. The only new code is `tests/e2e/test_I4_scenarios.py`, which imports the PR builders of T33 and T34 (`Pr`, `Plain`, `Funnel`, the T34 scripted-funnel checker) instead of copying them.

## Result in one paragraph
All eleven scenario rows of the card exist in `tests/e2e/test_I4_scenarios.py`. **Nine pass as the card writes them. Two (`test_I4_merge_commit`, `test_I4_rebase`) pass only at a re-worded value**: the per-commit facts hold AI 40 (lines each landed commit added), and 35 is asserted at PR level (`fact_pr_final`) and in `git-ai blame` on `main`. The card's single number 35 for the facts conflicts with the per-commit design; that conflict (ATT-021 AC1 versus AC3, and 07 section 1.2, as the independent review of `a4b95de` cites them) is an **OPEN OWNER DECISION**, not closed (defect 1). The tests keep asserting both numbers. The three consecutive green full-suite runs (`task test:e2e -- -k "I1 or I2 or I3 or I4"`, each after `STACK_ID=i4 task stack:down`) exist on `5a8beab` only (96 passed, 1 skipped each). After the review fixes the I4 file passes alone (11 of 11) but three consecutive full runs on the final SHA were NOT obtained: an I3 race was fixed, then an overloaded host crashed the worker through an unhandled `pg` error (defect 7, owner T05). The planning gate was run on `e65d774`, before the review fixes, and not re-run. The one skip is I2's helper-binary test (needs `task otel-helper:linux`, T19-q1, unchanged since I3). No code blocker was found; the open owner decision is the only item that is not closed, and the real-repo benchmark is UNVERIFIED (offline stand-in only, no GitHub access here; `docs/02-decisions.md` is not changed, T32: a stand-in must not be copied into 02).

## Evidence

| Check | Result |
|---|---|
| Setup: `pnpm install --frozen-lockfile`, `pnpm -C web install --frozen-lockfile`, `task native:build`, `task certs` | done (note: `task native:build` needs `pnpm install` first, the order in the instructions fails with `napi: command not found`) |
| I4 file alone, fresh stack, first run | 4 failed (my own test bugs: `landed_ai_lines` is an int, blame prompt keys are `<session>::<prompt>`), 7 passed; after the fixes 11 passed in 161 s |
| **Review-fix round** (coordinator's items 1 to 6), I4 file alone, fresh stack, tree equal to `cfdf682` | `11 passed, 438 deselected in 155.49s` (the new assertions: stored `client` version, `''` snapshot row, peak 35 after the merge, non-vacuous absence and blame checks, all pass) |
| Review-fix round, first full-suite attempt on `cfdf682` | `1 failed, 95 passed, 1 skipped in 614.61s`: `test_I3_install_creates_repos`, a race in I3's own test (asserts a finished `repo_sync` the instant the mirror has the tip). Fixed in `f65f10e` by waiting for the job (same assertion, not weakened); `tests/e2e/test_I3_scenarios.py` is outside I4's ownership, listed as a fix outside owned files |
| Review-fix round, full-suite attempts on `f65f10e` | **Not obtained: three consecutive green runs on the final SHA do not exist.** The host load average was 19 to 34 (about a dozen other agent stacks). One attempt was spoiled by my own overlapping scripts (two stack bring-ups at once). The next, clean attempt lost its worker container after about 15 minutes: `Connection terminated due to connection timeout` from Postgres, then an unhandled `error` event on the worker's LISTEN `pg` client crashed the process (defect 7), and every later test failed with no worker. I stopped that run and tore the stack down. The only complete three-run result is the one on `5a8beab` (96 passed, 1 skipped, three times), whose I4 tests are a subset of the current ones. The review-fix tests passed alone (11 of 11) |
| Formal run 1 (after `stack:down`), commit `5a8beab`, `-k "I1 or I2 or I3 or I4" -q -rs` | `96 passed, 1 skipped, 352 deselected in 402.91s (0:06:42)` |
| Formal run 2 (after `stack:down`) | `96 passed, 1 skipped, 352 deselected in 483.32s (0:08:03)` |
| Formal run 3 (after `stack:down`) | `96 passed, 1 skipped, 352 deselected in 423.69s (0:07:03)` |
| `ruff format --check` and `ruff check` on the I4 file | clean (`uv run --offline --group e2e ruff ...`, from the local uv cache) |
| Benchmark stand-in (`tests/bench/run.sh --offline`) | exit 0, report below |
| Planning gate `STACK_ID=i4 GATE_INTEGRATION=1 bash docs/agent-gates.sh I4 /tmp/I4.owned` on `e65d774` | **PASS** (`== GATE PASS for I4 at e65d7742216a4ab396c03ab4d9bf08f13e2669ad ==`): fmt, lint, 489 worker and package unit tests (2 skipped), 54 web tests, 1441 integration tests (3 skipped), forbidden-pattern checks, ownership. `task secrets:scan` printed `fatal: not a git repository` for the worktree's `.git` file inside the gitleaks container, then `no leaks found` (worktree artefact, as in I3). No load-sensitive failure this time |

Raw logs on the integrator's machine (outside the repo): `/tmp/I4-run-1.log`, `/tmp/I4-run-2.log`, `/tmp/I4-run-3.log`, `/tmp/I4-r3.log` (the I4 file alone), `/tmp/I4-bench-report.md`, `/tmp/I4-stats-N.log`.

## Scenarios

The card's history is built for every strategy: alice's PR has two commits; commit 1 has 40 agent lines (`src/app.py`) and 10 hand-written lines (`src/util.py`, reported with `git-ai checkpoint known_human`), commit 2 removes 5 of the AI lines and adds 5 human lines (`src/extra.py`). The one `time.sleep(3.5)` in the builder is the git-ai client's wall-clock debounce (09 TS20 item 3), not a server wait; all server waits use `wait_for`. The tests read only their own SHAs (the three fixture repos are shared) and the two tests that move the server clock restore it and drop the cached admin session (MRG2 pattern, autouse fixture in the file).

| Test | Result | What it asserts |
|---|---|---|
| `test_I4_merge_commit` (alpha) | pass | `merge_method = merge`; the PR's 2 commits in `pr_landed_commits`; merge commit `tracking = merge`, no fact rows for it, no note version (no CLI run); facts of the 2 commits exactly `(tracked, ai, 40)` and `(tracked, human, 15)`; `fact_pr_final` landed AI 35; `git-ai blame` on a fresh clone of `main` (notes from the server) shows 35 AI lines of alice's session in `app.py` and 0 in `util.py` |
| `test_I4_squash` (beta) | pass | squash commit: newest `note_versions.source = server_reconcile`, `created_by_platform`, `tracking = tracked` from `server`, facts `ai 35` and 50 lines in total, all `tracked`; `fact_pr_final` landed 35, outcome merged, `merge_method = squash`; blame on `main` equals blame at the PR head (35 and 35) |
| `test_I4_rebase` (gamma) | pass | 2 rebased commits, each newest version `server_reconcile` and `created_by_platform`; facts `(tracked, ai, 40)` and `(tracked, human, 15)`; `fact_pr_final` landed AI 35; blame on `main` 35 AI lines of the session |
| `test_I4_late_note` (beta) | pass | alice's CLI is signed out before commit 2; after the squash the job is `parked` with `waiting_on = note:<commit 2>` and no platform note exists; after she signs in and the note arrives the job is done (`waiting_on` NULL) and every squash assertion holds |
| `test_I4_untracked_pr` (beta) | pass | developer without git-ai; job parked, clock +25 h, sweep, job done with `deadline_passed`; no platform note; commit `untracked`; the only facts are `(untracked, untracked, 50)`, no human row |
| `test_I4_platform_precedence` (beta) | pass | after the squash is reconciled, alice's own token uploads a different valid note for the squash SHA (200, `success_count 1`); the upload is stored as exactly one new `note_versions` row with `source = client` (version count + 1); `GET /worker/notes/` still serves the server version byte for byte; the commit stays tracked from `server` (D9) |
| `test_I4_reconcile_idempotent` (beta) | pass | after the facts settle and no job is queued, a second `reconcile_merge` (same dedupe key, queued by SQL) finishes; `merge_method`, landed commits, `note_versions` count, fact rows and `fact_pr_final` rows are identical |
| `test_I4_funnel_scripted` (gamma, squash) | pass | 100 agent lines, snapshot 100, a later commit deletes 30, snapshot 70, merge: `fact_pr_final` peak 100, landed 70, rejected 30, `outcome merged`; M14 over `v_pr_review_rejection` 0.3; `ai_share_landed` 1.0, landed lines (70, 70) (T34's own checker, imported) |
| `test_I4_closed_unmerged` (gamma) | pass | 50 agent lines, closed: peak 50, landed 0, rejected 50, outcome `closed` |
| `test_I4_stage1_is_churn` (alpha, merge) | pass | the agent rewrites `src/app.py` 5 times and commits 20 lines: `fact_checkpoint` has 5 `ai_agent` rows for the session; M11 at least 5 x M02 (M02 = 20 landed AI lines); `fact_pr_final` peak 20, landed 20, rejected 0 (M14 unaffected). Observed on the stack after run 3: exactly 5 checkpoint rows, `lines_added` 100 (MET-018 AC1), `lines_deleted` 80 |
| `test_I4_synchronize` (beta) | pass | the branch is rebased onto a newer `main` and force-pushed: `reconcile_sync` done, both rewritten commits `server_reconcile`, a `pr_snapshot` job and rows for the new head, AI lines 35 at the old head and 35 at the new head, old snapshot untouched, the `''` row of both snapshots (human 15, untracked 0, FUN-002); the peak is stored only by `pr_final`, so the PR is then squash-merged and `fact_pr_final` shows peak 35, landed 35, rejected 0 ("peak unchanged") |

## Verifies: requirement IDs

| IDs | Result | Where |
|---|---|---|
| REC-001, REC-007, REC-010, REC-014, REC-016 | pass | `test_I4_squash` (the squash note comes from the pinned CLI, stored as `server_reconcile`; blame equals the PR head); T33's e2e re-ran in the baseline of I3 only, see "Not run" |
| REC-003, REC-004, REC-009 | pass | `test_I4_late_note` (park on the note, wake, done only with the server note present) |
| REC-005, REC-006 | pass | `test_I4_untracked_pr` (deadline, no CLI, `untracked`, never human) |
| REC-011 | pass | `test_I4_platform_precedence` |
| REC-012 | pass | `test_I4_merge_commit` |
| REC-015 | pass | `test_I4_rebase` |
| REC-017 | pass | `test_I4_squash`, `test_I4_rebase` (`pr_final` ran: a `fact_pr_final` row exists; the commits' facts exist after `note_arrived`) |
| REC-018 | pass | `test_I4_synchronize` |
| REC-020 | pass | `test_I4_reconcile_idempotent` |
| REC-021 | covered by imported test (T33), no I4 assertion | the card has no I4 scenario; T33's `test_T33_late_note_after_deadline_reruns` passed in the supplemental run (`-k "t33 or t34"` on the I4 stack after run 3, commit `5a8beab`: `19 passed, 430 deselected in 141.76s`) |
| FUN-001 | pass | `test_I4_funnel_scripted`, `test_I4_synchronize` |
| FUN-004, FUN-005, FUN-007 | pass | `test_I4_funnel_scripted` (peak 100, landed 70, rejected 30), `test_I4_synchronize`, `test_I4_stage1_is_churn` |
| FUN-006 | pass | `test_I4_closed_unmerged` |
| FUN-008 | pass (stored row), re-run idempotency covered by imported test | the stored row (outcome, merge method, counts) is asserted in `test_I4_funnel_scripted` and `test_I4_closed_unmerged`; the re-run check is T34's `test_T34_funnel_merge_commit` (supplemental run) |
| FUN-002 | pass | `test_I4_synchronize` (the `''` row of both snapshots: human 15, untracked 0); T34's `test_T34_mixed_human` and `test_T34_untracked_lines` also passed in the supplemental run |
| FUN-010 | partly | the data side (M11 = 100, M12 = 5.0 as 100 / 20) passes in `test_I4_stage1_is_churn`; the label of funnel stage 1 ("gross agent output" or "churn", never "rejected") is a dashboard text, I5 |
| MET-018 | pass | `test_I4_stage1_is_churn` |
| MET-021 | pass | `test_I4_funnel_scripted` (M14 = 0.3 from the view) |
| ATT-031 | stand-in only | benchmark below; the real largest-repo run is UNVERIFIED |
| NFR-004 | stand-in only | stand-in p95 2.2 s against 300 s; UNVERIFIED on a real large repo |
| CMP-012 | pass | the section below |

## Benchmark (T32 harness, stand-in)

**STAND-IN.** The checkout has no GitHub access, no `GITHUB_BENCH_TOKEN` and no network route, and the worktree holds one commit. So the benchmark ran offline (`--offline`) against a synthetic repository generated by a script (3000 commits on `main`, 400 files, 25 `refs/pull/N/head` heads of 3 to 12 commits, 3185 commits in total, 8.9 MiB pack; built by `python3 -I tests/bench/standin_repo.py <dir>`, seed 42, deterministic: a second build gave the same `refs/pull/1/head` SHA `0e9da7fd1b4a7c867094711e59b30e7c405ade03`). This does **not** satisfy ATT-031 or NFR-004 and it is **not** copied into `docs/02-decisions.md`, as T32 asks. Command: `STACK_ID=i4 BENCH_ENV_FILE=deploy/compose/.env.test BENCH_DISK_TYPE=ssd tests/bench/run.sh --repo-url /tmp/I4-bench-src --repo-id <uuid> --mirror-root /tmp/I4-bench-mirrors --bench-org-id <uuid> --offline --prs 20 --comments 50 --out /tmp/I4-bench-report.md` (exit 0, on the i4 stores while its worker was running; the bench org is removed at the end).

| operation | n | p50 | p95 | max | threshold (p95) | result |
|---|---|---|---|---|---|---|
| `landed_scan` (one push of 100 commits) | 10 | 0.715 s | 0.966 s | 0.966 s | 60 s | pass |
| `attribution_fact` (one commit) | 200 | 0.309 s | 0.581 s | 0.852 s | 10 s | pass |
| `pr_snapshot` (one PR) | 20 | 1.521 s | 2.227 s | 2.337 s | 300 s (hard gate) | pass |
| `comment_attribution` (one comment) | 50 | 0.172 s | 0.239 s | 0.335 s | 15 s | pass |

Inside `pr_snapshot`: blame 87% (p95 1.93 s), diff 6%, classify 7%. Machine: 10 cores, 16 GiB, SSD, Node 22.23.5, Apple M5, a host with other agents' stacks running (load average 10 to 25). Dataset fingerprint `9f5d0aa90f6a634a021d5be1512aa42bab03f14239e2611f1a95eae35dc59297`. The earlier T32 stand-in (a clone of this project, 188 commits) gave `pr_snapshot` p95 18.1 s; the two stand-ins say only that the harness works and that blame dominates. **No blocking defect against T34 or T07 is filed for NFR-004**, because no measurement on a real large repo exists; it needs a machine of the production worker size with GitHub access (UNVERIFIED, owner).

## Reconciliation duration, disk and memory (hand-off notes of the card)

Enqueue to done (`updated_at - created_at`) of done jobs on the stack after run 3, per merge method of the PR (n is tiny, orders of magnitude only; rows over 600 s dropped; includes the I3 tests' PRs):

| job | merge method | n | p50 | max |
|---|---|---|---|---|
| `reconcile_merge` | squash | 7 | 0.5 s | 3.1 s |
| `reconcile_merge` | rebase | 1 | 0.8 s | 0.8 s |
| `reconcile_merge` | merge | 2 | 0.0 s | 0.0 s (no CLI run) |
| `reconcile_sync` | any | 3 | 0.2 s | 0.4 s |
| `pr_snapshot` | any | 14 | 0.2 s | 0.2 s |
| `pr_final` | any | 12 | 0.1 s | 0.3 s |

The values for `reconcile_merge` are the runs of jobs that did not park; parked jobs (late note, deadline) are bounded by the test's own waits. Memory of the worker container, sampled with `docker stats` every 6 s during run 3 (77 samples): peak 99.5 MiB (the sandboxed CLI and git run in that container). Disk: `/var/lib/gitai/sandboxes` was 0 KiB in every sample (a sandbox lives for about a second and is removed; samples are too coarse to see it), `/var/lib/gitai/mirrors` peaked at 1352 KiB. These fixture repos are tiny; real peaks for a full clone per job need the real-repo run.

## UNVERIFIED items from 05 that I4 exercised (CMP-012)

| Item (05) | Outcome | Verified |
|---|---|---|
| Line 57: `git-ai ci` async upload via the daemon completes before a short-lived worker exits | In all three runs the squash, rebase, late-note and synchronize jobs ended with the server holding the `server_reconcile` note for every commit the job waited for (`git-ai await` plus the polling safety net, T33). No run needed a second try | partly (the local daemon on the test stack; not GitHub Actions) |
| Line 61: checkpoint event once per file per checkpoint with `lines_added` | 5 writes of one file gave exactly 5 `ai_agent` rows, `lines_added` 20 each | yes, for the stock client at the pinned commit |
| Line 451: upload SHAs are lower case on all paths | every SHA the stock client and the worker uploaded in the I4 scenarios was lower case (the landed scan and the note joins matched them) | partly (paths exercised) |

None was found false, so nothing needs adding to `docs/02-decisions.md`.

## Defects and observations

| # | Owner | Kind | Symptom and evidence | Action |
|---|---|---|---|---|
| 1 | Planning (I4 card, SPECS ATT/FUN wording), T24 (design) | **OPEN OWNER DECISION** (contract conflict, ATT-021 AC1 versus AC3 and 07 section 1.2 per the review of `a4b95de`; no code defect) | The card expects `fact_landed_attribution` AI = 35 for the merge-commit and rebase scenarios. The implemented contract (09 section 10 D3, 07 M01, ATT-020, `attribution_fact` reads `addedLines` of each landed commit) counts the lines each landed commit ADDED. A merge commit and a rebase land commit 1 (40 AI lines) and commit 2 (5 human lines, no AI), so the facts hold 40 AI and 15 human; a squash lands one net diff, so it holds 35 AI and 15 human; the PR-level `fact_pr_final.landed_ai_lines` (blame of the net diff) is 35 for all three. The tests assert both: 40 from the facts, 35 from `fact_pr_final` and from `git-ai blame` on `main`. Consequence for M01 and M02: AI lines that the developer deleted before the merge still count as landed AI when the PR is merged by merge commit or rebase, and do not when it is squashed, so M01 depends on the merge strategy | Owner or planning decides whether `attribution_fact` should count surviving lines (blame at the landed commit) or the card number should read "PR level"; no code change here |
| 2 | T09 (harness, known) | observation | `task test:e2e -- tests/e2e/test_X.py` runs the whole suite plus the file (the target puts its arguments after `tests/e2e`); use `-k` for one file, as the card does | none |
| 3 | T01 (setup order) | observation | `task native:build` fails with `napi: command not found` until `pnpm install --frozen-lockfile` has run; the setup list in the brief runs it first | run `pnpm install` before `task native:build` |
| 4 | T34, T29, T33 (test data, no defect) | observation | After run 3 the stack holds failed jobs from test data, none "not implemented": `pr_snapshot` "pr not found" (3), `pr_snapshot` "head unavailable" (2), `production_mark` "deployment not found" (1), `reconcile_merge` "merge push not recorded" (1). Same kinds as I3 defect 2 | none |
| 5 | I2 (carried) | observation | `test_I2_user_token` skips without the Linux helper binary (T19-q1) | planning side |
| 7 | T05 (worker job runtime; the api showed the same stack once) | **defect, not fixed here** (robustness under load; blocks reliable green runs on an overloaded host) | When Postgres connections time out, the worker logs `job notification connection lost; polling only` and then exits with `Unhandled 'error' event ... Error: Connection terminated unexpectedly` (Node `events` throw on the `pg` Client used for LISTEN). The container stays `Exited (1)`; the stack has no worker for the rest of the run and about 80 tests fail. The api container exited with the same trace once during a torn-down overlapping bring-up. Evidence: `docker logs gitai-i4-worker-1`, run on `f65f10e` at load 19 to 34. Expected: the 'error' event on that client is handled (reconnect or polling only, as the log line promises) and a lost connection never ends the process | Owner T05 (and T08 for the api): add an `error` listener on the LISTEN client; not a feature, but a fix in a file I do not own, so left for the owner |
| 8 | I4 (process) | observation | Overlapping `task stack:down` and `test:e2e` for one `STACK_ID` leave `Dead` containers and a 502 from caddy for the whole run; one stack, one run at a time | none |
| 6 | T32 | observation | `docs/handoffs/T32.md` says the bench slug is `bench-<8 hex>`; it is `bench-<12 hex>` since MRG2 | T32 hand-off wording |

## Privacy rules in force (09 TS32)

The I4 tests read ClickHouse and Postgres directly (as the harness does) and the notes route with alice's own token, and open no REST route that returns another person's per-line `session_key`, `agent` or `model`; so no access window is needed and none is asserted hidden here. T36 and T36F1 own those REST checks.

## Not run

- Real GitHub: the merge endpoints, a real squash or rebase made by GitHub, webhooks from a live App, `git-ai ci` on a GitHub Actions runner.
- The benchmark on the largest Sapiens-size repo (ATT-031, NFR-004): UNVERIFIED, owner.
- REC-021 and the FUN-008 re-run check have no assertion in I4's own tests (T33's and T34's e2e tests cover them and passed in the supplemental run).
- The label text of funnel stage 1 (FUN-010 AC2) and every dashboard: I5.

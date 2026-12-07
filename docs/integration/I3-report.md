# I3 report: GitHub

Checkpoint I3 (docs/tasks/I3-github.md), branch `integration/I3`, run by one integrator agent on a Mac (Docker, `STACK_ID=i3`). Tests ran inside the `e2e-runner` container against the compose test stack (`task stack:test`, `APP_ENV=test`, mock GitHub, bare remotes under `/remotes`, the stock git-ai CLI at the pinned commit). Nothing was built. One config value changed (defect 1). No server, web or fixture file changed, and nothing was added to `conftest.py`.

## Result in one paragraph
All scenario rows of the card exist in `tests/e2e/test_I3_scenarios.py` (22 scenario tests, plus `test_I3_job_audit` and `test_I3_route_audit`). After the independent review the suite was changed (details under "Review round 1") and then run for the formal result: `task test:e2e -- -k "I1 or I2 or I3"` gave **85 passed, 1 skipped** three times in a row, each after `STACK_ID=i3 task stack:down`, **on commit `da36a3c`** (pytest time 320 s, 307 s, 310 s). The one skip is I2's `test_I2_user_token` (it needs the Linux helper binary from `task otel-helper:linux`, T19-q1, unchanged). Commits after `da36a3c` change only `docs/` (this report and the hand-off). The job audit finds no job of a kind owned by T22 to T31 failed with "not implemented", and the route audit finds no 501, 5xx or 405 on the routes of T22, T27 and T31. T22 to T31's own e2e tests passed after the `.env.test` change (31 passed on `20c3cf6`, whose tests differ from `da36a3c` only in the I3 file). **Blocking defects: none.** One defect was fixed in this branch (defect 1). The planning gate did not end in PASS on this loaded machine (item 6 below). Three requirement areas could not be proven locally (GH-003, GH-043, ATT-003 partly), see the requirement table and "Not run".

## Evidence

| Check | Result |
|---|---|
| Baseline before writing I3: T22 to T31's own e2e (`-k "t22 or ... or t31"`, 31 tests), fresh stack | 31 passed, 399 s |
| Run 1 of the formal result (after `stack:down`), commit `da36a3c`, `-k "I1 or I2 or I3" -q -rs` | `85 passed, 1 skipped, 352 deselected in 319.77s` |
| Run 2 (after `stack:down`), `da36a3c` | `85 passed, 1 skipped, 352 deselected in 306.94s` |
| Run 3 (after `stack:down`), `da36a3c` | `85 passed, 1 skipped, 352 deselected in 309.92s` |
| T22 to T31 e2e re-run after the `.env.test` change (fresh stack, commit `20c3cf6`) | `31 passed, 407 deselected in 402.05s`. An earlier re-run (commit `cc49e06`) had 1 failure: `test_T23_install_creates_mirrors` asserts at once, after the mirrors exist, that a `github_backfill` job is queued for each repo, but `repo_sync` queues it after the fetch (a race under load, owner T23, no `wait_for`). I3's install test now awaits the two first-sync jobs; T23's test passed in the next re-run |
| Job audit on the stack after run 3: `SELECT kind, count(*) FROM jobs WHERE status = 'failed' AND last_error LIKE '%not implemented%' GROUP BY kind` | 0 rows (and `test_I3_job_audit` first asserts the jobs table holds finished jobs of nine I3 kinds) |
| `test_I3_route_audit` | pass (T22, T27, T31 routes) |
| T32 benchmark harness prerequisites: `pnpm --filter @gitai/worker build`, then `node server/packages/worker/dist/bin/gitai-bench.js` | builds; the script starts and exits 2 with `gitai-bench: missing required option(s): --repo-url, --repo-id, --mirror-root, --bench-org-id, --out` (a usage error; it needs a repo and a bench org, so no benchmark was run, that is I4) |
| Planning gate `GATE_INTEGRATION=1 bash docs/agent-gates.sh I3 /tmp/I3.owned` (on `65d2071`, before round 1) | **FAIL**, load-related, see defect 6; not re-run after round 1 |

The raw run logs are `/tmp/I3-r4-run1.log`, `/tmp/I3-r4-run2.log`, `/tmp/I3-r4-run3.log`, `/tmp/I3-t22-31-c.log` and the gate logs `/tmp/I3-gate.log`, `/tmp/I3-gate2.log` on the integrator's machine (outside the repo).

## Review round 1 (independent review of `92ddaf0`)

Changes, all in the I3 test file except where noted; nothing was weakened:
1. Requirement IDs now sit in the docstring of the test that asserts them; IDs without such a test are "partly" or "not verified" below. GH-006 got a real timing assertion (a delivery is answered in under 1 s) in the redelivery test. GH-025 is named on a new `test_I3_fresh_install_backfills_every_repo` (T26's `test_T26_fresh_install_backfills_every_repo`, by reference); GH-024 and GH-026 stay on the delegated backfill test.
2. The `time.sleep(5)` in `test_I3_automation_commit` is gone: a control bot commit is pushed on top, and the test waits for its facts and for no open job that names either SHA. **Named exception:** the three `time.sleep(1.3)` calls (merge test twice, comment test) are the git-ai client's wall-clock debounce (09 TS20 item 3, a known_human checkpoint within 1 s of an AI checkpoint is dropped), not server waits.
3. Assertions: `clients_by_os` and `coverage_api` now assert 200 and content for the member and manager (the linux group with the same install count; the org row; the alpha repo row with the same counts as the admin; the person scope and `person_id` refused with 403 and `per_person_disabled`), and say why `scope=team` may be empty (the stack has no teams). `facts_sync` posts a check run, queues the cycle, and fails if any source table has 0 rows or any pair differs, naming the tables. `job_audit` asserts finished jobs of nine kinds exist (so it ran after the scenarios) and that the server clock is not left moved.
4. The enterprise-fallback docstring is current. Isolation: the `clock` and `mock_github` fixtures reset the clock and clear runtime routes and the request log after each test, and every I3 test that moves time or adds a route uses them; `test_I3_job_audit` checks the clock.
5. Order: the backfill test deletes PR and deployment rows by SQL, and `facts_sync` does not propagate deletes (T30 hand-off), which made `facts_sync` fail in one run (Postgres 7 PRs, ClickHouse 10). The two backfill tests now run after `test_I3_facts_sync`.

## Scenarios

| Test | Result | Notes |
|---|---|---|
| `test_I3_install_creates_repos` | pass | 3 repos, a done `repo_sync` each, mirror dir at the pushed `refs/heads/main` tip for alpha, beta, gamma |
| `test_I3_webhook_bad_signature` | pass | wrong HMAC and no header: 401, no `webhook_deliveries` row, no job |
| `test_I3_webhook_redelivery_idempotent` | pass | one delivery row, one `pr_upsert` job |
| `test_I3_pr_lifecycle_rows` | pass | real push of a 2-commit branch plus push, open, synchronize, review, comment, merge deliveries: rows in `pull_requests`, `pr_commits`, `pr_events`, `pr_reviews`, `pr_review_comments`, `pushes` |
| `test_I3_merge_commit_landed_full_ancestry` | pass | 3 commits `tracked`, merge commit `merge`, no fact rows for it; facts over the three commits ai 8 and human 6; the 3 commits are 3 of 3 covered, the merge commit outside the denominator |
| `test_I3_conflicted_merge_counts_combined_diff` | pass | a real conflicting merge resolved by the fake agent has a note, class `tracked`, facts exactly `(tracked, ai, <session>, claude, 6)`: the 6 resolved lines, none of the merged-in lines |
| `test_I3_human_only_tracked` | pass | `tracked`, facts `(tracked, human, 7)`, no AI lines |
| `test_I3_untracked_after_grace` | pass | `pending`, then after `clock` +25 h and a sweep `untracked`; facts `(untracked, untracked, 5)` (nothing for M01); M03 covered 0, counted 1 |
| `test_I3_bot_commit` | pass | `bot`, 30 lines AI with agent `github-copilot-agent`; a server note then flips it to `tracked` with the note's facts |
| `test_I3_automation_commit` | pass | `dependabot[bot]`: class `automation`, no fact rows, outside the M03 denominator |
| `test_I3_local_agent_trailer_not_bot` | pass | `Co-authored-by` of `noreply@anthropic.com` and `noreply@openai.com`: `pending`, then `untracked`, never `bot` |
| `test_I3_force_push_unlands` | pass | B and C `landed=false` and their facts deleted; A stays |
| `test_I3_backfill_equals_webhooks` | pass | calls T26's `test_T26_backfill_equals_webhooks` (3 PRs, rows deleted by SQL, only `github_backfill` run, `backfill_progress` done, identical rows). T26's test already is this scenario, so it is the checkpoint's test by reference, not a copy. It runs after `test_I3_facts_sync` (it deletes rows) |
| `test_I3_fresh_install_backfills_every_repo` | pass | T26's `test_T26_fresh_install_backfills_every_repo` by reference: an installation event gives a finished backfill for alpha, beta, gamma (GH-025). Not a card row; added for GH-025 |
| `test_I3_identity_saml` | pass | `github_accounts` 501 linked to alice with source `saml`; her review resolves to her email |
| `test_I3_identity_enterprise_fallback` | pass after defect 1 | org-level provider answers null, the worker asks the enterprise provider, link source `saml` |
| `test_I3_comment_on_ai_line` | pass | comment on an AI line: `target_kind = ai`, the agent's session key and the origin commit; on a human line: `human`. The rows are `pr_review_comments` columns keyed by the GitHub comment id (09 section 10 D4), not a separate `comment_attribution` table |
| `test_I3_production_mark` | pass | C1 and C2 marked with the status time, C3 not, 2 commits and 12 AI lines released, `fact_deployment` row |
| `test_I3_facts_sync` | pass | for the default org the counts of `fact_pr`, `fact_pr_review`, `fact_pr_review_comment`, `fact_push`, `fact_check_run`, `fact_deployment` and the copies `repo_commits`, `note_sessions`, `note_ranges` equal Postgres (FINAL) |
| `test_I3_fork_alias` | pass | a Committed event with `repo_url` `https://github.com/alice/alpha` lands in `fact_committed` with `repo_id` of `acme/alpha` |
| `test_I3_coverage_api` | pass | one history on alpha (tracked, bot, plain, dependabot, clean merge): repo row tracked 2 (with the empty base commit), bot 1, untracked 2, pending 0, coverage 0.6; automation and the merge commit in no count; member and manager get 403 `per_person_disabled` for person scope and no person rows in other scopes |
| `test_I3_clients_by_os` | pass | the heartbeat sets `os = linux`; the admin's group `linux` has as many installs as `client_installs`; member and manager see no person identifier and are refused `person_id` |
| `test_I3_job_audit`, `test_I3_route_audit` | pass | see Evidence |

## Verifies: requirement IDs

| IDs | Result | Where |
|---|---|---|
| GH-004 | pass | `test_I3_webhook_bad_signature` |
| GH-005, GH-007 | pass | `test_I3_webhook_redelivery_idempotent` (one row, one job of kind `pr_upsert`), `test_I3_pr_lifecycle_rows` |
| GH-006 | pass | `test_I3_webhook_redelivery_idempotent`: a delivery is answered 202 in under 1 s (measured with `time.monotonic()`); the app containers have no route to GitHub (egress blocked), so no inline GitHub call is possible |
| GH-009, GH-010, GH-012 | pass | `test_I3_install_creates_repos` (mirrors, `repo_sync`); the first landed scan and backfill jobs per repo are asserted by T23's e2e (run in the baseline) |
| GH-013, GH-014 | pass | `test_I3_fork_alias` |
| GH-015, GH-017, GH-019, GH-020, GH-022, GH-023 | pass | `test_I3_pr_lifecycle_rows` (pushes, PR, commits, events, reviews, comments), `test_I3_comment_on_ai_line` (comment capture), `test_I3_production_mark` (deployment rows); check runs by T25's e2e in the baseline |
| GH-024, GH-026 | pass | `test_I3_backfill_equals_webhooks` (T26's scenario by reference; T26's docstring cites GH-026) |
| GH-025 | pass | `test_I3_fresh_install_backfills_every_repo` (T26's scenario by reference) |
| GH-034, GH-035 | pass | `test_I3_identity_saml`, `test_I3_identity_enterprise_fallback` |
| ATT-001, ATT-005, ATT-016, ATT-019 | pass | `test_I3_merge_commit_landed_full_ancestry` (classes, ai 8 and human 6 from the notes, the fact tuples `(commit_class, origin_kind, session_key, agent, lines)`) |
| ATT-003 | partly | I3 does not assert the push and PR that landed a commit (`repo_commits.pr_id`, the landing push); T24 and T33 cover them; no I3 test asserts it |
| ATT-004, ATT-012 | pass | `test_I3_human_only_tracked`, `test_I3_untracked_after_grace` (no human lines for `untracked`) |
| ATT-006 | pass | `test_I3_automation_commit` |
| ATT-007, ATT-013, ATT-017 | pass | `test_I3_bot_commit` |
| ATT-010, ATT-011 | pass | `test_I3_untracked_after_grace`, `test_I3_local_agent_trailer_not_bot` |
| ATT-015 | pass | `test_I3_conflicted_merge_counts_combined_diff` |
| ATT-008 | pass | `test_I3_local_agent_trailer_not_bot` |
| ATT-022 | pass | `test_I3_merge_commit_landed_full_ancestry` (coverage not reduced by the merge commit) |
| ATT-023 | pass | `test_I3_force_push_unlands` |
| ATT-025 | pass | `test_I3_comment_on_ai_line` |
| ATT-027, ATT-028, ATT-029 | pass | `test_I3_coverage_api` |
| ATT-030 | pass | `test_I3_clients_by_os` |
| PRD-003, PRD-009 | pass | `test_I3_production_mark` (provider `github_deployments`) |
| FCT-001, FCT-002, FCT-004, FCT-008 | pass | `test_I3_facts_sync` (the deployment row reaches `fact_deployment` in `test_I3_production_mark`) |
| MET-010 | pass | `test_I3_coverage_api` (coverage = (tracked + bot) / (tracked + bot + untracked)) |
| CMP-012 | pass | the section below |
| GH-003 | not verified | webhook subscriptions are a setting of the real GitHub App; the mock cannot show them. The events the server accepts and turns into jobs are covered by T22's replay of every fixture |
| GH-042 | partly | the enterprise SAML path is tested; the enterprise OIDC provider (EMU) path has a mock route (`t27_graphql.json`) but I3 has no test for it (not checked whether T27's worker integration test covers it) |
| GH-043 | not run | the missed-webhook catch-up (a scheduled backfill) needs a time-driven scenario; only the backfill itself is proven (GH-024 to GH-026) |

## UNVERIFIED items from 05 that I3 exercised (CMP-012)

| Item (05) | Outcome | Verified |
|---|---|---|
| Line 451: upload SHAs are lower case on all paths | every SHA the stock client uploaded in the I3 scenarios (notes of 3-commit, conflicted-merge, human and comment histories) came from git and is lower case; the landed scan matched them to `repo_commits` | partial (the paths exercised only) |
| Line 57: `git-ai ci` async upload completes before a short-lived worker exits | not exercised: it is a CI-runner behaviour on real GitHub Actions | not verified |
| Lines 107 and 120: ureq body cap, Cube routes | not exercised (Cube is I5) | not verified |
| Line 470: CAS `metadata` keys | not exercised (the stock client makes no CAS call, as I2 found) | not verified |

None was found false, so nothing needs adding to `docs/02-decisions.md` from this checkpoint.

## Defects and observations

| # | Owner | Kind | Symptom and evidence | Action |
|---|---|---|---|---|
| 1 | T02 (env), T27 (test) | defect, fixed here, not blocking | `deploy/compose/.env.test:81` had `GITHUB_ENTERPRISE_SLUG=` empty, so `identity_sync` never asks for the enterprise SAML or OIDC provider (`identity_sync.ts` `syncSaml`: `slug !== null`) and the card's `test_I3_identity_enterprise_fallback` timed out ("the worker asked for the enterprise SAML provider") | set the fake value `acme-enterprise` (one config value, committed here); the passing `test_I3_identity_saml` is unaffected because the org query answers first |
| 2 | T34, T29, T33 (test data, no defect) | observation | After the runs the stack holds failed jobs that are consequences of test data, not defects: `pr_snapshot` "pr not found" (3 after run 3; `production_mark` "deployment not found" also appeared in an earlier run) come from T26's step that deletes PR and deployment rows by SQL while their follow-up jobs are still queued; `pr_snapshot` "head unavailable" (2) is a fixture delivery with an unrendered `{{sha:...}}` placeholder (the redelivery test posts `opened.json` as is, as T22 does); `reconcile_merge` "merge push not recorded" is `test_I3_pr_lifecycle_rows` merging a PR without posting the merge push (reconciliation is I4). No failure is "not implemented" | none |
| 3 | T24 (observation) | observation | Every scenario creates a fresh bare `acme/alpha`, and each landing with a zero `before` un-lands the commits of the test before it, so tests that read repo-wide totals cannot be combined in one run. I3 therefore reads only its own SHAs (the coverage test builds its own single history) | none |
| 4 | T30 (observation) | observation | `facts_sync` does not propagate Postgres deletes to ClickHouse (T30 hand-off, documented). In one run this made `test_I3_facts_sync` fail (pg 7 PRs, ch 10; deployments 2 against 3) because T26's backfill scenario had deleted rows by SQL after they were copied. The backfill tests now run after the facts test. Also: the facts test now queues a `facts_sync` cycle itself (deployment-level job, dedupe `facts_sync`) instead of waiting up to 120 s for the schedule | none |
| 5 | I2 (carried) | observation | `test_I2_user_token` skips without the Linux helper binary (T19-q1) | planning side |
| 6 | T24, T33 (observation, load-sensitive tests) | observation, not blocking | The planning gate (`GATE_INTEGRATION=1 bash docs/agent-gates.sh I3`) did not end in PASS on this machine. Causes: (a) the host load average was 20 to 34 (about a dozen other agent sessions and their stacks); under it T24's `large_commit_stays_responsive` (`worker/src/attribution.test.ts:82`, longest step under 10 ms) measured 23.7 ms in the first run and passed in the next two runs and when run alone; T33's `reconcile_merge > a failing fork run leaves no token or key in last_error or the logs` (`worker/test/reconcile.int.test.ts`) hit its 30 s timeout in the last gate run (1393 other integration tests passed) and passed when run alone (`task test:integration -- server/packages/worker/test/reconcile.int.test.ts`: 19 passed). (b) `web/` is not a workspace member, so `fmt`, `lint` and `test:unit` fail until `pnpm -C web install --frozen-lockfile` has run (done once, same lockfile install as the root one; with it the web format, lint and 47 web tests passed in the last gate run). (c) `task secrets:scan` reports `fatal: not a git repository` for the worktree's `.git` file inside the gitleaks container, then `no leaks found` (a worktree artefact: the history scan cannot run there). All other gate checks passed in the last gate run: fmt, lint, 481 worker and package unit tests, 47 web tests, native tests, 1393 integration tests, forbidden-pattern checks, ownership | the owners may want a longer timeout or a CPU-time based assertion; planning should run the gate once on an idle machine and run `task secrets:scan` from a normal clone |
| 7 | T23 (test race, no product defect) | observation | `test_T23_install_creates_mirrors` reads the jobs of each repo right after the mirrors exist and failed once (`github_backfill` not yet queued; `repo_sync` queues it after the fetch) on a loaded machine; it passed in the other re-runs. A `wait_for` on the jobs would fix it. I3's install test awaits them | T23 owner |

Fixes made by this checkpoint to files outside its own: `deploy/compose/.env.test` line 81 (defect 1).

## Job queue latency and mirror disk use (hand-off notes of the card)

Enqueue to done is `updated_at - run_after` of done jobs on the stack of run 3 (commit `da36a3c`), keeping rows with `0 <= d < 120` (rows whose `run_after` the moved test clock put in the future are dropped). **n is small (1 to 60 rows), so these are orders of magnitude only, not benchmarks**, on a laptop with a load average of 14 to 20. The query:

```sql
SELECT kind, count(*) AS n,
       round((percentile_cont(0.5) WITHIN GROUP (ORDER BY d))::numeric, 2) AS p50_s,
       round((percentile_cont(0.95) WITHIN GROUP (ORDER BY d))::numeric, 2) AS p95_s,
       round(max(d)::numeric, 2) AS max_s
FROM (SELECT kind, extract(epoch FROM (updated_at - run_after)) AS d FROM jobs WHERE status = 'done') t
WHERE d >= 0 AND d < 120 AND kind IN (<the kinds below>) GROUP BY kind ORDER BY kind;
```

| kind | n | p50 | p95 | max |
|---|---|---|---|---|
| `push_record` | 12 | 0.03 s | 0.12 s | 0.15 s |
| `pr_upsert` | 9 | 0.11 s | 0.29 s | 0.38 s |
| `review_upsert` | 4 | 0.05 s | 0.09 s | 0.09 s |
| `review_comment_upsert` | 5 | 0.07 s | 0.12 s | 0.12 s |
| `check_upsert` | 2 | 0.07 s | 0.10 s | 0.10 s |
| `deployment_upsert` | 4 | 0.08 s | 0.11 s | 0.11 s |
| `repo_sync` | 5 | 0.26 s | 0.65 s | 0.73 s |
| `github_backfill` | 6 | 0.37 s | 0.89 s | 0.97 s |
| `landed_scan` | 14 | 0.14 s | 0.33 s | 0.36 s |
| `attribution_fact` | 60 | 0.19 s | 0.66 s | 0.80 s |
| `note_arrived` | 49 | 0.02 s | 0.07 s | 0.17 s |
| `sweep` | 9 | 0.10 s | 0.62 s | 0.65 s |
| `comment_attribution` | 3 | 0.20 s | 0.20 s | 0.20 s |
| `identity_sync` | 8 | 0.10 s | 0.86 s | 0.95 s |
| `production_mark` | 1 | 0.08 s | 0.08 s | 0.08 s |
| `facts_sync` | 8 | 0.53 s | 0.89 s | 0.93 s |

Mirror disk use after the runs (fixture repos with a handful of commits): `acme/alpha` 516 KiB, `acme/beta` 104 KiB, `acme/gamma` 104 KiB (`du -sk` in the worker container, `/var/lib/gitai/mirrors`).

## Not run

- Real GitHub: webhook subscriptions (GH-003), `git-ai ci` upload timing, GitHub App installation tokens against api.github.com, real SAML or EMU identity data.
- Squash and rebase attribution (I4); dashboards (I5).
- The enterprise OIDC identity path and the scheduled missed-webhook catch-up in an end-to-end test.
- The T32 benchmark itself (I4); only its start was checked.
- The whole default e2e suite (the card asks for `-k "I1 or I2 or I3"`).

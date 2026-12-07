# MRG2 hand-off

## Built
Suite isolation after MRG1: the e2e failures that appeared only in a whole run (macOS and GitHub Actions) and two Linux-only integration failures. Branch `task/MRG2-suite-isolation`. Only tests changed, plus one line of the bench tool (see item 5). No assertion was weakened, skipped or deleted.

| Failing test | Root cause | Fix |
|---|---|---|
| `test_T12_key_lifecycle_and_storage`, `test_replay_endpoint` (T15), `test_service_key_uploads_and_cannot_read` (T21): 401 `unauthenticated` | The `clock` fixture does reset the server clock after every test (conftest.py is fine). The cause is the cached `stack.admin` session of the harness (`Stack._admin`, one web session for the whole run). While an I3 test has the server clock 1 to 25 hours ahead, the server sees that session as expired and revokes it. After the reset the cached object is dead, so every later `stack.admin` call (T12, T15, T21, in file order after I3) gets 401. Alone these tests pass because no test killed the session before. | `tests/e2e/test_I3_scenarios.py`: autouse fixture `_restore_server_clock` that, after each I3 test, resets the clock when it is moved and drops the cached admin (`stack._admin = None`, so the next `stack.admin` signs in again). The fixture is local to the I3 file; `conftest.py` and `lib/stack.py` (T09) are untouched. |
| `test_T36_pr_summary[merge]`, `[squash]`, `test_T36_pr_sessions_can_open`, `test_T36_attribution_pending_then_ready`: `session_key` is `None` | The T34 fixtures name GitHub's author `alice@acme.example`. Alone, no person owns that address, so MRG1's `claim_authorship` (which only filled NULL author ids) resolved the PR and its commits to the test's alice. In a whole run an earlier test (T27, I3) signs `alice@acme.example` in, so the identity sync resolves the PR and its commits to THAT person; the NULL guard skipped the update, the PR authors were not visible to the test's alice, and PRV1 fails closed (key null). | `tests/e2e/test_T36_dashboard.py` `claim_authorship`: the two UPDATEs no longer require `author_person_id IS NULL`. They still touch only this test's own PR and its landed commits. |
| `test_I3_coverage_api` (`tracked` 1, expected 2) | The window of `GET /v1/coverage` was `min(landed_at)` to `max(landed_at)` of the six named commits, with the base commit counted "tracked too" only when it fell inside. Alone, the landed scan runs in push mode and every commit gets the push time, so the base commit is inside. In a whole run `acme/alpha` already has a landed tip from earlier tests, the scan runs in initial mode (`landed_scan.ts`, `initialLandingTimes`), each commit gets its own time, and the base commit (made first) is landed before the first of the six, outside the window. | `tests/e2e/test_I3_scenarios.py`: the test keeps the base commit (`_dev_with_base` already returned it), waits for it to be landed and puts it in the window query. Expected counts unchanged (2, 1, 2, 0). |
| `test_I3_install_creates_repos` (local only) | Not reproduced in any of my runs (whole suite twice, I3 file twice); it passed every time. No separate cause found; if it recurs it is a different issue from the ones above (it was not in the CI failure list). | none |
| `adm1_admin.int.test.ts` "an org admin turning codes off ..." (`expected 1 to be +0`, Linux CI) | Race in the test: the mail of the first code is sent asynchronously, the test read `sink.to(email).length` right after the 202, so on a slower host the first mail arrived after the count and made it differ from the later count. | `server/packages/api/test/adm1_admin.int.test.ts`: `await sink.waitFor(inA.email, 1)` before taking the count. Same assertion. |
| `gitai_bench.int.test.ts` `other_orgs_survive_the_cleanup`, `same_seed_same_dataset` (child exit 1 after 363 ms and 48 ms, Linux CI) | The bench org's slug was `bench-<first 8 hex of the org id>`. The org id is a UUIDv7: its first 8 hex digits are the timestamp divided by 65.5 s, so every id made within the same 65 s window gets the same slug, and `orgs.slug` is UNIQUE. The preceding test `keep_leaves_the_bench_rows` (`--keep`) leaves its org row, so the next run inserted a duplicate slug and exited 1 at once. On the faster Linux runner the tests are about 20 s apart (inside one window); on macOS each takes about 55 s, so it only fails when the window does not roll over. The Linux run needs no Docker reproduction: the failing runs lasted 48 ms and 363 ms and `bench_smoke` and `keep` passed. I could not make the failure appear on macOS; the cause is shown by the id layout and the timings, and the fix removes it. | `server/packages/worker/src/bin/gitai-bench.ts`: slug is `bench-<last 12 hex of the id>` (random bits), with a comment. |

Known flakes left alone as instructed: `test_T24_merge_commit_repo`, `test_T31_repo_coverage`.

## Files edited and their owners
| File | Owner |
|---|---|
| `tests/e2e/test_I3_scenarios.py` | I3 (editable) |
| `tests/e2e/test_T36_dashboard.py` | T36 (test file; the task said to fix the isolation) |
| `server/packages/api/test/adm1_admin.int.test.ts` | ADM1 |
| `server/packages/worker/src/bin/gitai-bench.ts` | T32 (one expression: the slug) |
| `docs/handoffs/MRG2.md` | MRG2 |

## Tested how
`STACK_ID=mrg2`, macOS, Node from `.nvmrc`. See the Evidence section.

## Deviations
`stack._admin = None` touches a private attribute of the T09 `Stack` from an I3 fixture. The alternative (changing `lib/stack.py` or `conftest.py`) is not allowed for this task; a follow-up for T09 is below.

## Contract gaps and questions
None.

## Follow-ups
- T09 owner: `Stack.admin` could re-login when the cached session answers 401, or the `clock` fixture could drop it; then no test needs to know. The I3 fixture can then be deleted.
- T32: docs/handoffs/T32.md names the slug `bench-<8 hex>`; it is now `bench-<12 hex>`.
- Any test that moves the clock past the session lifetime must use the same pattern (reset, then drop `stack._admin`).
- A raw batch whose blob is missing (a test that inserts `raw_batches` rows, T41) makes the replay in T15 list a failed batch when it runs later on a stack that was not recreated; I hit this only when I re-ran a subset on the stack left by a whole run; on a stack brought down first (`task stack:down`) it did not occur.

## Evidence
Commit under test `0ecba85` (only this file changes after it). `STACK_ID=mrg2`, fresh stack (`task stack:down` first).

`task test:e2e -- tests/e2e/test_I3_scenarios.py tests/e2e/test_T12_keys.py tests/e2e/test_T15_replay.py tests/e2e/test_T21_cas_bundles.py tests/e2e/test_T36_dashboard.py` (the task passes the arguments after `tests/e2e`, so this is the whole suite in its normal order; I3, T12, T15, T21, T36 all passed in it):
```
tests/e2e/test_I3_scenarios.py ........................                  [ 19%]
tests/e2e/test_T12_keys.py ....                                          [ 32%]
tests/e2e/test_T15_replay.py ..                                          [ 33%]
tests/e2e/test_T21_cas_bundles.py ...............                        [ 55%]
tests/e2e/test_T36_dashboard.py .............                            [ 80%]
===== 429 passed, 5 skipped, 4 deselected, 1 warning in 1731.21s (0:28:51) =====
```
Earlier whole run with the same fixes (before the commit, same code): 428 passed, 1 failed: `test_T27_identity.py::test_T27_review_resolves_to_person` timed out at 90 s waiting for the identity sync (`alice and bob are linked`). It passed in the next two runs (I3, T12, T15, T21, T27, T36 together: 59 passed except the T15 stale-batch case above; and the whole suite above). Treated as a load flake of the 90 s wait; not related to the changes.

Integration, `STACK_ID=mrg2`, after `pnpm exec tsc -b tsconfig.build.json`:
`task test:integration -- adm1_admin.int` : `Test Files 1 passed (1)`, `Tests 8 passed (8)`.
`task test:integration -- ai_bench.int` (the bench test file): `Test Files 1 passed (1)`, `Tests 9 passed (9)`.
Format and lint of the changed files: `prettier --check`, `eslint --max-warnings 0`, `ruff format --check`, `ruff check` all clean. The full `task lint` and `task test:integration` of the whole repo were not re-run.

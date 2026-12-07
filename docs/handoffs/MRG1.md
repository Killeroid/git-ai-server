# MRG1 hand-off

## Built
Merge fixes after PRV1, PRV2 and ADM1 landed in main. Only e2e test files changed. No code bug was found.

| Failing test | Root cause | Class |
|---|---|---|
| `test_T21_cas_bundles.py::test_read_owner_and_other` (KeyError 'content', line 289) | `GET /worker/cas` uses `policy.canReadTranscript`; an org admin now needs an access window (PRV2). Without one the result is the per-item `error: forbidden`, so there is no `content` key (the response shape is unchanged). | test update: new assertion that the admin without a window gets `forbidden` and no content, then the admin opens a window through the dev user's web session (the CLI token is the same person) and the original assertions run unchanged |
| `test_T21_cas_bundles.py::test_cas_two_orgs` (KeyError, line 367) | Same, for Globex's admin reading an object of another person. | test update: window opened in the Globex org first |
| `test_T35_cube.py::test_T35_scope_team_small_team_denied` (TypeError, line 1089) | An admin without a window is treated like a member (PRV2), so the one-person team rolls up and the share is null. | test update: `open_window(admin, t.slug)` first; assertions unchanged |
| `test_T36_dashboard.py::test_T36_pr_summary[squash]` (line 228), `::test_T36_pr_sessions_can_open` (line 285), `::test_T36_attribution_pending_then_ready` (line 311) | PRV1: `session_key`, `agent`, `model` are null unless every author of the PR is visible. The T34 fixtures give GitHub's PR and commit author a fixed address no person owns, so the PR (and for squash the landed commit) has no resolved author, and the rule fails closed (`authorsVisible` with an empty set needs everyone-visibility). `[merge]` passed because its landed commits carry alice's real address. | test update: helper `claim_authorship` resolves the PR and its landed commits to alice (as the identity sync does for a real login); in `pr_sessions_can_open` the admin, superuser and analyst open an access window first, and the member now expects `session_key` null (PRV1 rule); every other assertion unchanged |
| `test_T40_admin.py::test_T40_settings_roundtrip` (line 245) | ADM1: the audit row of a finite `retention_days.transcripts` carries `dry_run_events` (0 here). The key count 24 already held. | test update: expected details include `"dry_run_events": 0` |

Not reproduced: `test_T12_key_lifecycle_and_storage`, `test_replay_endpoint` and `test_service_key_uploads_and_cannot_read` pass on an isolated stack (load flakiness in the combined run).

Integration: `task test:integration` on an isolated stack had 2 failing files. `reconcile.int.test.ts` (30 s timeout) passes when run alone (flaky under load). `gitai_bench.int.test.ts` (3 tests, child exits 1 instead of 2) failed only because `@gitai/compat` had no `dist` yet (child process runs `tsx` against built packages); it is a build-order matter of a fresh checkout and passes after `task lint` has built `dist` (the gate runs lint before the tests).

## Tested how
`STACK_ID=mrg1`: the 8 e2e tests together (8 passed), then the gate (see the final report for its output).

## Deviations
None. No test was weakened, skipped or deleted.

## Contract gaps and questions
- The `claim_authorship` finding is a UX point for the owner: a member's own PR whose author login is not yet resolved to a person shows no session key, agent or model to that member (strict fail-closed reading kept, PRV1-q1). No question file written; behaviour as decided.

## Follow-ups
- Integrator: the e2e files named in PRV2's hand-off should keep being run after each privacy change.

# I2 report: telemetry

Checkpoint I2 (docs/tasks/I2-telemetry.md), branch `integration/I2`, run by one integrator agent on a Mac (Docker, `STACK_ID=i2`). Tests ran inside the `e2e-runner` container against the compose test stack (`task stack:test`, `APP_ENV=test`, `DEV_AUTH=1`, `EGRESS_PROFILE=test`, `OTEL_AUTHENTICATOR=proxy`), with the stock git-ai CLI at the pinned commit (v1.7.7 in the runner). Nothing was built: no server, web, deploy or fixture file changed, and no fixture was added to `conftest.py`.

## Result in one paragraph
All I2 scenarios of the card exist (`tests/e2e/test_I2_scenarios.py`, 24 tests: the card's 20 scenario rows plus `test_I2_ingest_throughput`, `test_I2_session_id_join`, `test_I2_prompt_storage_is_noop` and `test_I2_route_audit`). `task test:e2e -- -k "I1 or I2"` gave **61 passed, 1 skipped** three times in a row, each after `STACK_ID=i2 task stack:down` (test commit `a41323c`; one more run after review round 1 on `2908f48` also passed; 158.7 s, 145.6 s and 159.0 s of pytest, 211 s, 212 s and 226 s including the teardown and the bring-up from nothing). The one skip is `test_I2_pending_otlp_held`: it needs T48 (`pending.hold` is still the placeholder), see defect 1. **Open defects marked blocking: none found in merged tasks.** One scenario (pending OTLP held) cannot be proven until T48 merges, so "zero blocking defects" holds only if that scenario is accepted as T48's. The route audit finds no 501, 5xx or 405 on any route of T15 to T21.

## Evidence

| Check | Result | Where |
|---|---|---|
| `task test:e2e -- -k "I1 or I2" -rP -q`, runs 1, 2, 3 (each after `STACK_ID=i2 task stack:down`), commit `a41323c` | 61 passed, 1 skipped, 262 deselected each time | the raw logs live outside the repo (`/tmp` of the integrator's machine); the pytest summary lines are pasted below |
| Route audit, T15 to T21 rows (`test_I2_route_audit`, I1's `tools/route_audit.py`) | 17 route rows: statuses 200 x 3, 400 x 3, 401 x 6, 404 x 4 (the four unknown-id routes below), 0 x 501, 0 x 5xx | below |
| Earlier runs on the way (not counted) | First whole run: 19 passed, 2 failed, 1 skipped (a test bug each: ClickHouse table names without the `gitai.` prefix, and "OS in `client_installs`" expected from a 15-minute heartbeat); the first formal run 1 failed once in `test_I2_raw_replay` (test bug: it replayed the range of the newest batch, which was most likely stamped ahead by an earlier test that moves the server clock, so `from` was not before `to`; I did not inspect the row); all three fixed in `a41323c`, then three green runs | this file |
| `GATE_INTEGRATION=1 bash docs/agent-gates.sh I2 /tmp/I2.owned` | its output is in the final message (it needs a committed tree, so it cannot be inside the commit it checks) | not in this file |

Pytest summary lines (the raw logs live outside the repo, in `/tmp` of the integrator's machine, so they are pasted here):
```
commit a41323c, run 1: 61 passed, 1 skipped, 262 deselected in 158.74s (0:02:38)
commit a41323c, run 2: 61 passed, 1 skipped, 262 deselected in 145.56s (0:02:25)
commit a41323c, run 3: 61 passed, 1 skipped, 262 deselected in 159.01s (0:02:39)
commit 2908f48 (review round 1, one run on a torn-down stack, then torn down): 61 passed, 1 skipped, 262 deselected in 139.11s (0:02:19)
```
Review round 1 (commit `2908f48`) changed the tests only: `test_I2_pending_otlp_held` skips only when every answer is 403 with `pending_approval` (any other 403 fails) and its negative check waits on a control session instead of sleeping; `test_I2_route_audit` now checks the handler's own 404 body for the four unknown-id routes (the held-batch route is reached on `api:8080` directly, because Caddy sends `/internal/*` to the web app) and a control that an unregistered path answers "route not found"; the replay tests count the archived batches that hold the SHA (a batch's daemon may upload others), check `replayed_at`, and use a control event or `wait_for` instead of `time.sleep`. Two intermediate runs of that round failed on my own checks (a principal-wide batch count that the daemon's own uploads changed, a 404 body that has `details`, and `/internal/*` answered by the web app); fixed before the green run above. Only the one run on `2908f48` was made (the three-run exit criterion was met on `a41323c`).

Route audit rows (T15 to T21), raw:
```
  401 T16 POST /worker/metrics/upload
  401 T16 POST /worker/logs/upload
  400 T15 POST /v1/admin/raw/replay
  404 T15 POST /internal/held-batches/:id/release
  404 T17 GET /v1/sessions/:session_key/transcript
  401 T19 POST /v1/otel/token
  200 T19 GET /.well-known/jwks.json
  200 T19 GET /.well-known/openid-configuration
  401 T19 POST /v1/otlp/v1/:signal
  200 T20 GET /worker/releases
  200 T20 GET /worker/releases/
  404 T20 GET /worker/releases/:channel/download/:file
  404 T20 GET /downloads/gitai-otel-helper/:version/:file
  401 T21 POST /worker/cas/upload
  400 T21 GET /worker/cas/
  400 T21 GET /worker/cas
  401 T21 POST /api/bundles
```
(T15, T17 and T20 answer 404 because the audit names an id, session or version that does not exist; 401 means the route exists and wants credentials, which the scenarios and the T-task tests supply. T18 has no api route.)

## Requirement IDs in "Verifies"

Pass means a test of this checkpoint asserts it against the live stack.

| ID | Result | Test (tests/e2e) |
|---|---|---|
| ORG-014 | pass | `test_I2_otel_org_from_home` (erin, home Globex: rows carry Globex's org id; proxy mode only) |
| OTL-020 | pass | `test_I2_otel_identity_from_token`, `test_I2_user_token` (forged `user.email` is overwritten by the token's identity) |
| ING-001, ING-006 | pass | `test_I2_committed_matches_stats` (`ai_additions`, `ai_accepted` and `git_diff_added_lines` equal `git-ai stats --json`) |
| ING-002, ING-003 | pass | `test_I2_metrics_batch_partial_error` (200, one error by index, the other events stored) |
| ING-005 | partial | event ids 1 (Committed), 4 (Checkpoint) and 5 (SessionEvent) arrive from the stock client; ids 2, 3, 6 to 9 are covered by T16's decoder and ingest tests, not re-run here |
| ING-007 | pass | `test_I2_checkpoint_rows` (kind `ai_agent`, `lines_added` > 0, one row per file per checkpoint) |
| ING-010 | pass | `test_I2_metrics_replay_idempotent` (three posts, FINAL counts unchanged) |
| ING-011, PRV-017 | pass | `test_I2_prompt_exclusion`, `test_I2_exclusion_before_archive` |
| ING-012, ING-013 | pass | `test_I2_raw_replay` (rows deleted from ClickHouse, the hour replayed through `POST /v1/admin/raw/replay`, restored once; a second replay changes nothing), `test_I2_exclusion_before_archive` (the archive blob exists) |
| ING-015 | pass, with a note | `test_I2_client_install_tracked`: version, person and upload times come from the stock client's uploads; the OS only arrives with a heartbeat (daemon: every 15 minutes, 05 section 4), so the test posts a heartbeat for the same install with alice's credentials (ING-014 AC2) |
| TRN-001, TRN-003, TRN-004, TRN-005 | pass | `test_I2_transcript_stored_and_owner_only` (alice 200, member 403, org admin 200 with one `transcript.read` audit row, platform superuser 200 with an audit row in alice's org, platform analyst 403, no audit row for the owner's own read) |
| TRN-009, TRN-010, TRN-011, TRN-012 | pass | `test_I2_cas_bundles_contract` (with credentials the shapes of 05 sections 6 and 7; without, 401); the stock CLI never calls these endpoints (`test_I2_prompt_storage_is_noop`) |
| OTL-001, OTL-002, OTL-009, OTL-012 | pass | `test_I2_otel_fixture_to_facts` (shared pilot token, rows in `fact_edit_decisions`, `fact_cc_cost`, `otel_logs`; no prompt-like attribute, empty body), `test_I2_otel_content_stripped` |
| OTL-003 | pass | `test_I2_otel_identity_from_token` |
| OTL-004 | pass | `test_I2_otel_identity_from_token`, `test_I2_user_token` (token from `POST /v1/otel/token` and from the helper binary) |
| OTL-008, OTL-013 | pass | `test_I2_unknown_tool_quarantined` (quarantine only; a `pending` `otel_sources` row after the discovery job) |
| OTL-014 | pass, route stubbed | `test_I2_quarantine_replay`: the `otel_quarantine_replay` job enqueued directly, as the card allows, because `POST /v1/platform/otel-sources/:name/onboard` (T47) is still a 501 stub |
| OTL-017 | pass (join mechanics) | `test_I2_session_id_join`: the join works; the equality itself rests on the recording, see "Session-id answer" |
| CMP-004, CMP-005 | pass | `test_I2_releases_pinned` (four channels on the pinned version, checksum of `SHA256SUMS`, `install.sh` verifies, no credentials) |
| CMP-012 | pass | the section below |
| CMP-013 (large commits) | pass | `test_I2_large_commit_no_committed` (7,000 added lines: a note, no `fact_committed`, no error; a control commit afterwards shows the flush had its turn) |
| CMP-014 (metrics, partly) | partly | the 200-with-errors path of a partly bad batch; a batch with `failure_count > 0` is not exercised (the server never reports a whole-batch failure for a bad event) |
| NFR-009 | partial | the batch is archived before acknowledgement (every batch has a raw blob; replay restores rows). The ClickHouse-stop test is T44's, planned for I6 |
| PRV-014 | pass for the server side | content attributes are not stored (`test_I2_otel_content_stripped`); the managed-settings templates keep the four flags `"0"` (T20's `test_content_flags_off`, not re-run here) |

## Session-id answer (09 section 10 F5, 06 M3, 05 line 42)

Question: does Claude Code's OTel `session.id` equal git-ai's `external_session_id`?

- **Evidence (the only evidence for the equality):** the real recording (`docs/otel-recording-findings.md` item 8, two real interactive Claude Code 2.1.331 sessions, OTEL2): `session.id` on every metric, log event and span equals the session id in the transcript file name and in the hook payloads. git-ai's `external_session_id` is the session id the Claude hook carries (`session_id`, the `s_` key, is its hash, T06 hand-off).
- **What `test_I2_session_id_join` proves:** join mechanics only. With the fake agent (hook payloads that carry a UUID) the stock client writes that UUID as `external_session_id`, and OTLP posted with `session.id` set to the same UUID joins `fact_edit_decisions.session_id = fact_checkpoint.external_session_id`. It does not prove that Claude Code's own `session.id` equals the hook id: the test chose both.
- **Not verified:** one live Claude Code session driving the git-ai hooks and OTel at the same time (no Claude Code and no account in the sandbox). Verdict: **equal according to the real recording; the join works; a simultaneous live capture is outstanding (I6).**

## UNVERIFIED items from 05 that I2 exercised (CMP-012)

| Item (05) | Outcome | Verified |
|---|---|---|
| Line 33: `prompt_storage` is a no-op at the pinned commit | With `prompt_storage = "local"` in the client config (daemon restarted), the transcript still uploaded in full (`excluded = 0`, `raw_json` present); nothing was uploaded to CAS or bundles for that person. `test_I2_prompt_storage_is_noop` | verified for `local` only (`notes` and `default` not run) |
| Line 42: OTel `session.id` equals the hook `session_id` | see above | verified from the real recording only; `test_I2_session_id_join` proves the join, not Claude's equality; live capture outstanding |
| Line 470: CAS `metadata` keys "none produced at this commit" | The stock client made no CAS or bundle call in any I2 session (`cas_objects` and the `cas` and `bundle` raw batches of that person stay empty) | verified (the client never calls them, so no keys are produced) |
| Line 120 and 107: ureq 10 MB cap, Cube `/api/cube/*` | not exercised (Cube is T35, I3/I4) | not verified |
| Line 57: `git-ai ci` async upload | not exercised (GitHub, I3) | not verified |
| Line 451: upload SHAs lower case, all paths | every SHA in the I2 uploads is lower case; the hook paths only | partial, as in I1 |

None was found false, so nothing needs adding to `docs/02-decisions.md` except the session-id line.

## Defects and observations

| # | Owner | Kind | Symptom and evidence | Action |
|---|---|---|---|---|
| 1 | T48 | open, not yet built | `pending.hold` is the placeholder (`server/packages/core/src/pending.ts`), so a pending person's OTLP post is answered 403 (`[403, 403]` for metrics and logs) instead of 2xx with a held batch under `raw/pending/{person_id}/` (ORG-021, 09 section 10 G35 item 8). `test_I2_pending_otlp_held` is skipped with that reason and has the full assertions for after T48 (it fails, not skips, if the answer is 2xx but the batch is not held) | T48 must merge, then the skip disappears by itself. Same dependency as T16, T17, T19, T21 skips |
| 2 | T40, T47 | stubs, scenario fallbacks used | `PUT /v1/admin/settings/prompt_exclusion_patterns` (T40) and `POST /v1/platform/otel-sources/:name/onboard` (T47) are 501 stubs. The exclusion tests write the `settings` row by SQL (as T17's test does) and the replay test enqueues `otel_quarantine_replay` directly; both are allowed by the card | re-run those two with the routes when T40 and T47 merge |
| 3 | T17 or core (test hygiene, no defect) | observation | The prompt-exclusion matcher caches the list for 60 s of server time and counts only forward (`core/src/exclusion.ts`: `age >= 0 and age < 60 s`). The `clock` fixture resets to real time after a test, so a second exclusion test within a minute of the first would still read the first test's cache entry (fetched at its own moved time). `test_I2_exclusion_before_archive` failed on that in my first run. The I2 helper advances 300 s further each time it is used; T17's own test has one use and is not affected | none; recorded for anyone writing a second exclusion test |
| 4 | T15 (observation) | observation | A raw batch's `received_at` is the server clock's. A test that moves the clock (I1's token refresh moves it two hours ahead) can leave batches stamped in the future, so "the newest batch" need not be the batch of the current test (suspected cause of my first failure, not inspected). `test_I2_raw_replay` selects its batch by principal | none |
| 5 | T16 (observation) | observation | The stock daemon sends a heartbeat (the only source of `client_installs.os`) every 15 minutes, so a short e2e run never sees an OS; ING-015 itself does not list the OS | none |
| 6 | T19 (observation) | observation | The Linux helper binary (`task otel-helper:linux`) had to be built once on this machine for `test_I2_user_token`; the runner has no Rust. The T19-q1 proposal (build it in the runner image or make `test:e2e` depend on it) is still open: on a machine that never ran the target, `test_T19_helper_end_to_end` and `test_I2_user_token` skip | planning side, as T19-q1 |
| 7 | I2 setup | observation | In a fresh worktree `deploy/compose/certs/` is empty and the api exits at start (`cannot read an RSA private key from /certs/otel-jwt.pem`, caddy cannot load its certificate): `task certs` has to run once per checkout. AGENTS.md section 3 says so; recorded because the first `stack:test` of a new worktree fails without it | none |

Fixes made by this checkpoint to files outside its own: **none**.

Flaky steps seen: none in the three formal runs. The earlier failures listed under "Evidence" were bugs of my first test versions.

## Observed ingest throughput and settings for later checkpoints

- Throughput: one 2,000-event metrics batch was accepted in 0.16 to 0.34 s (request time): 12,124, 5,957, 9,050 and 6,667 events/s in the four runs I kept (one failed run, three formal runs); all 2,000 rows were in `fact_committed` within the wait. This is a single request on a loaded laptop, not the T44 load profile.
- OTel fixtures: `tests/fixtures/otel/claude-code-session.jsonl`, `claude-code-with-content.jsonl`, `codex-cli-session.jsonl` (synthetic, T18) and `tests/fixtures/otel/real/claude-code-2.1.331-{metrics,logs,traces}.jsonl` (real, OTEL2, not used by I2).
- OTLP mode that ran: **`proxy`** (api forwards to the collector after verifying the JWT). Not run here: `oidc` and `shared` mode end to end (the `-k` tests are skipped outside proxy mode; T19's own tests cover `oidc`).
- Per-user OTel tokens: **enabled** (`POST /v1/otel/token`, one-hour RS256 JWT; the helper binary obtains one and `OTL-020` overwrites the client's `user.email`). The shared pilot token works only while exactly one org exists.

## Not run

- A real Claude Code session with git-ai hooks and OTel at the same time (session-id, above).
- `oidc` and `shared` OTLP modes end to end; gRPC OTLP.
- The ClickHouse-stop durability test (NFR-009, T44, I6).
- T20's Windows and Linux installer scripts, and the T45 rollout kit.
- Whole default e2e suite (the card asks for `-k "I1 or I2"` only).

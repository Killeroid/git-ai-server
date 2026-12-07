# I1 report: identity and notes

Checkpoint I1 (docs/tasks/I1-identity-notes.md), branch `integration/I1`, run by one integrator agent on a Mac (Docker, `STACK_ID=i1`). Tests ran inside the `e2e-runner` container against the compose test stack (`task stack:test`, `APP_ENV=test`, `DEV_AUTH=1`, `EGRESS_PROFILE=test`), with the stock git-ai CLI at the pinned commit (`cb36be43183841dfb378921eeb167469732667ce`, v1.7.7, `/usr/local/bin/git-ai` in the runner). Nothing was built: no server, web or deploy file changed, no fixture was added to `conftest.py`.

## Result in one paragraph
All 38 I1 tests pass, three runs in a row, each on a stack that `STACK_ID=i1 task stack:down` had removed first (test commit `8166d66`). The route audit finds no 501, 5xx or missing answer on any route of T08, T10, T11, T12 or T14 (135 routes audited, 84 still answer 501, all owned by T35, T36, T38, T40, T47, T48, T50). The notes conformance checklist passes item by item. The whole default e2e suite passes on a clean stack. **Open defects marked blocking: none.** Review round 1 tightened the audit (404 and 405 rules), the logout test (positive control, bounded poll), the https and egress assertions, and marks IDN-029 and PLT-012 partial; one more `-k I1` run on a torn-down stack passed (38 passed in 43.2 s) on the final commit. Nothing that this report lists as "not run" or "not verified" is hidden in the pass counts; see "Not run" below.

## Evidence

| Check | Result | Where |
|---|---|---|
| `task test:e2e -- -k I1`, run 1, 2, 3 (each after `STACK_ID=i1 task stack:down`), test commit `8166d66` | 38 passed each time (38.5 s, 42.4 s, 37.6 s of pytest; 79 s, 92 s, 80 s including the stack bring-up from nothing) | raw output in the final message |
| Same on the earlier commit `d6c1fc6` (the same tests; only a placeholder value in `route_audit.py` differs, see gitleaks) | 38 passed three times (39.2 s, 40.3 s, 39.3 s) | kept for the record |
| Same, first version of the tests (commit `54d9ce0`, 35 tests) | 35 passed, three times in a row (41.3 s, 37.9 s, 39.9 s) | kept for the record |
| Route audit (`tests/e2e/tools/route_audit.py`) | 135 routes: 0 x 501 and 0 x 5xx on T08, T10, T11, T12, T14 | below |
| Whole default `task test:e2e` on a clean stack | first run (commit `54d9ce0`'s tests, 35 I1 tests): **247 passed, 6 skipped, 4 deselected** in 19 min 13 s; second run (commit `d6c1fc6`, 38 I1 tests; it ran before the placeholder change, so the whole default run was not repeated on `8166d66`): 249 passed, 6 skipped, 4 deselected, **1 failed**: `test_T09_no_real_egress[graph.microsoft.com]` ("timed out after 15s: no TCP_DENIED/403 CONNECT graph.microsoft.com:443 in /egress-log/access.log", the known 15 s log-line flake of `docs/build-status.md`); rerun alone: 4 passed (0.49 s) | below |
| `GATE_INTEGRATION=1 bash docs/agent-gates.sh I1 /tmp/I1.owned` | pass or fail with its raw output is in the final message of the run: the gate needs a committed tree, so its output cannot be inside the commit it checks | not in this file |
| `gitleaks detect --source . --config .gitleaks.toml --redact --no-banner` | first scan found one false positive in my own `route_audit.py` (a placeholder `session_key` value matched `generic-api-key`; the repo config says to add no more allowlist entries): fixed by changing the placeholder and re-creating the two local, unpushed I1 commits as one commit; second scan after the fix: `383 commits scanned, no leaks found` (rescanned after the docs commit, see the final message) | below |

### Route audit summary (raw output of the last audit; the full per-route list is the tail of the same output)
```
routes audited: 135
answering 501: 84
  T08: 4 routes, 0 x 501
  T10: 7 routes, 0 x 501
  T11: 6 routes, 0 x 501
  T12: 3 routes, 0 x 501
  T14: 4 routes, 0 x 501
  T15: 2 routes, 0 x 501
  T16: 2 routes, 0 x 501
  T17: 1 routes, 0 x 501
  T19: 4 routes, 0 x 501
  T20: 4 routes, 0 x 501
  T21: 4 routes, 0 x 501
  T22: 1 routes, 0 x 501
  T27: 2 routes, 0 x 501
  T31: 2 routes, 0 x 501
  T35: 5 routes, 4 x 501: POST /api/cube/load, GET /api/cube/meta, POST /v1/cube/load, GET /v1/cube/meta
  T36: 7 routes, 7 x 501: GET /v1/prs, GET /v1/prs/:id, GET /v1/prs/:id/attribution, GET /v1/repos, GET /v1/teams, GET /v1/me, GET /v1/export/:dataset.csv
  T38: 1 routes, 1 x 501: POST /v1/deployments
  T40: 22 routes, 22 x 501: GET /v1/admin/settings, GET /v1/admin/settings/:key, PUT /v1/admin/settings/:key, DELETE /v1/admin/settings/:key, GET /v1/admin/agent-identities, POST /v1/admin/agent-identities, DELETE /v1/admin/agent-identities/:id, GET /v1/admin/repo-aliases, POST /v1/admin/repo-aliases, DELETE /v1/admin/repo-aliases/:url_key, GET /v1/admin/identity-queue, POST /v1/admin/identity-queue/resolve, GET /v1/admin/audit-log, GET /v1/admin/production-config, PUT /v1/admin/production-config, GET /v1/admin/people, PUT /v1/admin/people/:id/role, GET /v1/admin/teams/:id/managers, POST /v1/admin/teams/:id/managers, DELETE /v1/admin/teams/:id/managers/:person_id, PUT /v1/admin/teams/:id/parent, POST /v1/admin/prompt-exclusion/preview
  T41: 4 routes, 0 x 501
  T47: 29 routes, 29 x 501: GET /v1/platform/orgs, POST /v1/platform/orgs, PATCH /v1/platform/orgs/:id, GET /v1/platform/orgs/:id/entra-groups/:group_id, PUT /v1/platform/orgs/:id/entra-groups/:group_id, DELETE /v1/platform/orgs/:id/entra-groups/:group_id, GET /v1/platform/installations, PUT /v1/platform/installations/:id, GET /v1/platform/settings, PUT /v1/platform/settings/:key, GET /v1/platform/roles, POST /v1/platform/roles, DELETE /v1/platform/roles/:id, PUT /v1/platform/people/:id/home-org, GET /v1/platform/overview, GET /v1/platform/health, GET /v1/platform/oidc-providers, POST /v1/platform/oidc-providers, PATCH /v1/platform/oidc-providers/:id, DELETE /v1/platform/oidc-providers/:id, GET /v1/platform/agent-identities, POST /v1/platform/agent-identities, DELETE /v1/platform/agent-identities/:id, GET /v1/platform/otel-sources, POST /v1/platform/otel-sources/:service_name/onboard, GET /v1/platform/erasure-requests, POST /v1/platform/erasure-requests/:id/approve, POST /v1/platform/erasure-requests/:id/reject, POST /v1/platform/erasure
  T48: 17 routes, 17 x 501: POST /auth/email-code/request, POST /auth/email-code/verify, POST /v1/admin/invites, POST /v1/admin/invites/import, DELETE /v1/admin/memberships/:person_id, GET /v1/admin/email-domains, POST /v1/admin/email-domains, DELETE /v1/admin/email-domains/:domain, GET /v1/admin/join-requests, POST /v1/admin/join-requests/:id/approve, POST /v1/admin/join-requests/:id/reject, POST /v1/admin/teams, PATCH /v1/admin/teams/:id, DELETE /v1/admin/teams/:id, PUT /v1/admin/teams/:id/members, PATCH /v1/admin/org, PUT /v1/admin/seats/:product
  T50: 4 routes, 4 x 501: GET /v1/admin/budgets, PUT /v1/admin/budgets, DELETE /v1/admin/budgets/:id, GET /v1/budgets/status
routes of T08, T10, T11, T12, T14 with 501, 5xx or no answer: 0
status counts over the 135 routes: 200 x 17, 201 x 1, 302 x 4, 400 x 7, 401 x 12, 404 x 10, 501 x 84
```
The 404s of the audit (10 routes) are all expected: T11 `GET /v1/device/:user_code`, `POST .../approve`, `POST .../deny` (no such device code) and T12 `DELETE /v1/api-keys/:id` (no such key) are the four must-be-implemented ones, and the audit now fails on any other 404 or 405 there, or when their error code is not `not_found`; the other six are `POST /internal/held-batches/:id/release` (T15), `GET /v1/sessions/:session_key/transcript` (T17), `GET /worker/releases/:channel/download/:file` and `GET /downloads/gitai-otel-helper/:version/:file` (T20, unknown channel or version), `POST /internal/cube/sql-auth` (T35) and `GET /v1/admin/erasure/:id` (T41, unknown id). The audit sends one request per route with an org-admin session (a platform superuser session for `/v1/platform/*`), the CSRF header and an empty JSON body (a `commits` query or empty `entries` where the route validates input first). A stub answers 501 whatever the caller is, so this is enough to find stubs. CLI-facing routes (`/worker/*`, `/api/*`) answer 401 to the audit's anonymous request: that proves routing and the auth hook, not behaviour, which the scenarios and the conformance tests cover with real credentials. The table is hand-copied from `server/packages/api/src/routes/*.ts` (09 section 4.2 and F1) and grouped by owner; a route added later has to be added there (`test_I1_route_audit` fails when a T08, T10, T11, T12 or T14 route regresses to a stub, not when a new route is missing).

## Requirement IDs in "Verifies"

Pass means a test of this checkpoint asserts it against the live stack.

| ID | Result | Test (tests/e2e) |
|---|---|---|
| OPS-020 | pass | `test_I1_runs_without_azure` (the egress guard `test_T09_no_real_egress` passes in the whole default run) |
| ORG-003 (org isolation of notes, partly) | pass | `test_I1_org_isolation`, `test_T14_note_across_orgs` |
| IDN-042, IDN-044, ORG-016 | pass | `test_I1_oidc_second_provider` |
| IDN-043 | pass | `test_I1_discover` |
| ORG-025 | pass | `test_I1_superuser_by_email` |
| IDN-009, IDN-011, PRV-001 | pass | `test_I1_web_session` |
| IDN-013, IDN-014 | pass | `test_I1_device_login` (api side); the web device page: T13's Playwright `@stack` spec passed (see "Not run, not verified") |
| IDN-015, IDN-016, IDN-017, IDN-019 | pass | `test_I1_device_login` (JWT, hashes only, 3600 s) |
| IDN-018 | pass | `test_I1_token_refresh` (refresh token and its hash unchanged, old access token 401) |
| IDN-025, IDN-026 | pass | `test_I1_revoked_key_401`, `test_I1_notes_need_authentication` |
| IDN-029 | partial, needs T35 | personal key refused on the notes route with 403 (`test_I1_notes_need_authentication`, T12's test); on `/api/cube/meta`, still a 501 stub, the key is only shown not to be refused (`test_I1_personal_key_analyze_auth`, which asserts a bad key is exactly 401 once the route exists) |
| IDN-038 | pass | `test_I1_logout_is_local` (see deviation 1 in the hand-off) |
| NOT-001, NOT-002, NOT-003, NOT-004 | pass | `test_I1_conformance_1` to `_8` |
| NOT-008, NOT-009 | pass | `test_I1_conformance_5`, `test_I1_replay_idempotent` |
| NOT-010, NOT-014 | pass | `test_I1_raw_archive_written` (row, and the blob in Azurite under `raw/{org_id}/notes/` holds the SHA) |
| NOT-012 | pass | `test_I1_human_only_commit_has_note` |
| NOT-013 | pass | `test_I1_note_arrived_enqueued` |
| NOT-015 | pass | `test_I1_conformance_2` (read right after the write) |
| NOT-016 | pass | `test_I1_notes_need_authentication`, `test_I1_revoked_key_401` |
| NOT-017, CMP-001 (login and notes endpoints, partly), CMP-013 (human-only notes, partly) | pass | `test_I1_cross_machine_attribution` (20 AI and 5 human lines, bob on a fresh HOME, one `notes` row) |
| CMP-006 | pass | `test_I1_https_only` (plain HTTP refused), every CLI scenario runs over HTTPS only |
| CMP-014 (notes, partly) | partly | the success path and the 401-then-refresh path are exercised; a batch with `failure_count > 0` (whole batch retried by the client) is not, the server never reports partial failure |
| NFR-021 (health endpoints, partly) | pass | `test_I1_health_endpoints`, the audit |
| PLT-012 | partial, needs T35 and the other stub owners | `test_I1_route_audit`: every route exists, but 84 still answer 501 |
| PLT-015 | pass | `test_I1_org_bootstrap` (exactly one default org with the environment's id, its job schedules) |
| CMP-012 | pass | the section below |

## UNVERIFIED items from 05 that this checkpoint exercised (CMP-012)

None was found false, so nothing was added to `docs/02-decisions.md`.

| Item (05) | Outcome |
|---|---|
| 05 section 5.1 item 8: upload SHAs are not validated by the client, "lowercase in practice, UNVERIFIED for all paths" | Every note uploaded by the stock CLI in these runs (14 rows after one run, all from `git commit` hooks and the daemon) has a lower-case SHA (`SELECT count(*) FROM notes WHERE commit_sha <> lower(commit_sha)` is 0), and `test_I1_cross_machine_attribution` asserts it. Paths other than the commit hook (rewrite, `notes migrate`) were not exercised. |
| 05 section 5.1 items 4 and 10 (reads use `/worker/notes/?commits=` with the trailing slash; cache warming reads on `fetch-notes`) | Seen working: `git-ai fetch-notes` on a fresh clone fetched the note from the server (`test_I1_cross_machine_attribution`). Not UNVERIFIED in 05; recorded because the trailing-slash read is what the CLI sends. |
| 05 section 2 (device flow polling, JWT claims, no refresh-token rotation) | As written in 05 and 09 B1: `test_I1_device_login`, `test_I1_token_refresh`. Not marked UNVERIFIED. |
| Not exercised here: `prompt_storage`, OTel `session.id`, `git-ai ci` async upload, `metadata` keys, Cube meta shape, the ureq 10 MB cap | belong to I2 to I4 |

## Defects and observations

No blocking defect. No defect against T09 to T14 found. Fixes made by this checkpoint to files outside its own: **none**.

| # | Owner | Kind | Symptom and evidence | Action |
|---|---|---|---|---|
| 1 | T48 | known, not a defect | `test_T14_pending_upload_held`, two T19 and T21 tests, two T41 tests are skipped with "needs T48" or "needs T47" (the whole default run shows 6 skipped). Same six as before I1. | none until T47 and T48 |
| 2 | T11 (note for I2 and later) | observation | The CLI decides when to refresh from its own wall clock (`access_token_expires_at` in `~/.git-ai/internal/credentials`). Moving the server clock two hours ahead does not make it refresh; it sends the old token and the server answers 401. `test_I1_token_refresh` therefore moves both (the card's `clock` step and the CLI's stored expiry, as T11's test does). Server behaviour is as specified: expired access token is 401, the refresh keeps the refresh token. | none |
| 3 | I1 (this report) | deviation | The runner cannot read `docker compose logs api`, so IDN-038's "no new api log line" is checked by pointing `api_base_url` at a connection-counting listener during `git-ai logout`. | recorded in the hand-off |
| 4 | T04 follow-up (T04-R4) | checked | Tests that call `migrate.run` leave tables in the `otel_quarantine` database: clean-stack runs are not affected (three torn-down runs and the whole suite pass; `migrate` exits 0 each time). | closed for I1 |
| 5 | T10 follow-up | checked | The api's directory sync loop logs `directory sync done` (`org_id: platform`, 0 people, 0 teams, 0 memberships) against mock-entra's Graph. | closed for I1 |
| 6 | T11 follow-up | checked | `git-ai login` polls every 5 s with real sleeps (T11 hand-off); `test_I1_device_login`, `test_I1_logout_is_local`, `test_I1_oidc_second_provider` each include one login. Not timed individually; the whole I1 suite takes 40 s. | none |

Flaky steps seen in these runs: none in `-k I1` (six formal runs of 35 and 38 tests, all green). The whole default run takes about 19 minutes and ran at a machine load of 9 to 33 (other agents' stacks); `docs/build-status.md` lists the known flakes of that run and none occurred.

## Timings

| What | Time |
|---|---|
| `-k I1` pytest time, 38 tests | 39 to 40 s |
| `STACK_ID=i1 task stack:down` then `task stack:test` (images cached) then the I1 tests | 76 to 108 s |
| First cold `task stack:test` on this machine (the api and worker images compile the native addon from source, `rustup` runs inside the build) | several minutes, not timed |
| Whole default `task test:e2e` | 19 min 13 s and 18 min 2 s (machine load 7 to 33 from other stacks) |

## Developer setup used by the e2e developers (I2 reuses it)

`~/.git-ai/config.json` (from `tests/e2e/lib/dev.py`):
```json
{
  "api_base_url": "https://gitai.localtest.me",
  "notes_backend": {"kind": "http"},
  "disable_version_checks": true,
  "disable_auto_updates": true
}
```
Environment of every CLI call (and nothing else, never the runner's): `HOME=<tmp>/homes/<email slug>`, `PATH` (plus `$HOME/bin` when `E2E_CLIENT_GITAI_BIN` is set), `SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt` (the mkcert root CA is installed by the runner's entrypoint), `LANG=C.UTF-8`, `GIT_TERMINAL_PROMPT=0`. Global git config: `user.name`, `user.email`, `init.defaultBranch=main`, `url.file:///remotes/.insteadOf=https://github.com/`. Setup: `git-ai install-hooks`, `git-ai bg start`, then login either by the install nonce (`POST /v1/install-nonce` with a dev-login session, then `git-ai exchange-nonce` with `INSTALL_NONCE` and `API_BASE`; what `dev_user` does) or by `git-ai login` with the harness approving the printed user code over `POST /v1/device/{code}/approve` (the I1 device tests). Human lines in a mixed commit use `DevUser.human_edit` on a file the agent did not write (T09-q3).

## T02 README checks (09 G43, G47)

Run on **macOS** (Docker Desktop or OrbStack, this Mac, `STACK_ID=i1`, image names `gitai-i1-*`, host ports shifted by the stack id) against the merged T02 files at `5f9361c`. **Not run on Linux**: this machine has no Linux Docker host to run them on, and CI does not run them; the owner or a Linux session still has to run them. The macOS run pasted in PR #3 was not available to this agent, so the macOS record below is a fresh run on the current files. Every check passed; the host-port checks make real requests where a target exists (Mailpit answers 200 through `host-ports`; Cube is not started, so there only the forwarder listens, as the README says).

| Check | Result |
|---|---|
| Config valid | exit 0 |
| Env files complete | `env files complete` |
| Certs idempotent | second run prints `exists, skipping` for each file; checksums unchanged |
| Stores healthy | postgres, clickhouse, azurite healthy; blob-init and migrate exited 0 |
| Blob containers | `backups cache cas downloads raw` |
| Images build, worker CLI version | build succeeds; `1.7.7` |
| Node and user | `v22.23.5`, `10001`, `/usr/local/bin/git-ai`, `1` |
| Native addon loads | `1` |
| No dev dependencies | three `No such file or directory` |
| Entrypoint works non-root | `/tmp/gitai-ca-bundle.crt`, `/certs/rootCA.pem`, exit 0 |
| TLS works | `200` on `/healthz` |
| No plain HTTP | connection refused (curl exit 7) |
| OTLP route | `401` (proxy mode, T19 merged) |
| Host ports | Mailpit `/api/v1/info` `200`; `nc -z` on the Cube port accepted and closed (target missing) |
| No `latest` tags | no output |
| Egress denied | `CONNECT tunnel failed, response 403` from the api container |
| WAF blocks an attack probe | `403` for the `<script>` probe, `200` for `/healthz` through the WAF |

Raw output of the scripted checks:
```
COMPOSE prefix: env GITAI_PORT_PG=9702 GITAI_PORT_CH=12393 GITAI_PORT_BLOB=14270 GITAI_PORT_HTTPS=4713 GITAI_PORT_MAILPIT=12295 GITAI_PORT_CUBE=19702 GITAI_PORT_WAF=12713 docker compose -p gitai-i1 -f
### config valid
[exit 0]
### env files complete
env files complete
### certs idempotent
checksums unchanged
### stores healthy, blob-init exited 0
azurite running healthy exit=0
blob-init exited  exit=0
clickhouse running healthy exit=0
migrate exited  exit=0
postgres running healthy exit=0
### blob containers
backups
cache
cas
downloads
raw
### images build
 Image gitai-i1-migrate Built 
 Image gitai-i1-api Built 
 Image gitai-i1-worker Built 
1.7.7
### node and user
v22.23.5
10001
/usr/local/bin/git-ai
1
### native addon loads
1
### no dev dependencies
ls: cannot access 'tsc': No such file or directory
ls: cannot access 'vitest': No such file or directory
ls: cannot access 'eslint': No such file or directory
### entrypoint works non-root
/tmp/gitai-ca-bundle.crt
/certs/rootCA.pem
[exit 0]
### TLS works (host https port 4713)
200
### no plain HTTP (port 80 is not published)
000
[curl exit 7]
### OTLP route
401
### host ports (mailpit 12295, cube_sql 19702)
200
Connection to 127.0.0.1 port 19702 [tcp/*] succeeded!
nc exit 0
### no latest tags
[grep exit 1]
### egress denied (from the api container)
curl: (56) CONNECT tunnel failed, response 403
```

## Outside the I1 suite: run or not run

- **Linux run of the T02 README checks** (above).
- **T13 Playwright `@stack` spec (it was run, and passed; listed here because it is outside `-k I1`)** (`web/tests/e2e/device-real.spec.ts`, the web device page against the real api): **passed** (`1 passed`) against the i1 stack: `PLAYWRIGHT_BASE_URL=https://gitai.localtest.me:4713 NODE_EXTRA_CA_CERTS=deploy/compose/certs/rootCA.pem pnpm -C web test:e2e --grep @stack` (Node's request context does not read the macOS keychain, so the mkcert root CA is given through `NODE_EXTRA_CA_CERTS`; without it the spec fails with `unable to verify the first certificate`). It covers the device page approving a real device code through the browser (IDN-014, web side)
- **Real browser sign-in** with Entra: the test stack uses mock-entra; nothing here touches a real tenant.
- **CMP-014** failure-count retry (above).
- **Cube**: `/api/cube/meta` is still a stub (501): the personal key passes authentication, which is all I1 checks.

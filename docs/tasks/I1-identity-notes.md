# I1 — Integration checkpoint: identity and notes

> Incorporates 09 §10 amendments: A1, B1, B2, B3, F1, G34, G35, G36, G38, G43, G44, G47, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M1 + M2 exit |
| Runs after | T01–T14 merged (T14 is the last, in wave 6) |
| Blocks | I2, and every wave-7 task that needs real auth or notes |
| Verifies | OPS-020, ORG-003 (partly: org isolation of notes), IDN-042, IDN-043, IDN-044, ORG-016, ORG-025, IDN-009, IDN-011, IDN-013, IDN-014, IDN-015, IDN-016, IDN-017, IDN-018, IDN-019, IDN-025, IDN-026, IDN-029, NOT-001, NOT-002, NOT-003, NOT-004, NOT-008, NOT-009, NOT-010, NOT-012, NOT-013, NOT-014, NOT-015, NOT-016, NOT-017, CMP-001 (partly: login and notes endpoints), CMP-006, CMP-013 (partly: human-only notes), CMP-014 (partly: notes), NFR-021 (partly: health endpoints), PLT-012, PLT-015, PRV-001, IDN-038, CMP-012 |
| Size | M (one integrator agent, 1–2 days) |
| Branch | `integration/I1` |

**Goal:** Prove with the stock, unmodified git-ai CLI at the pinned commit that a developer can log in, commit AI-assisted code, and that a second developer on a fresh machine sees the same AI attribution.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:e2e -- -k I1` passes 3 runs in a row on a clean stack (`task stack:down` then `task stack:test`), the route audit shows no 501 on routes owned by T10–T14, and `docs/integration/I1-report.md` lists zero blocking defects.

## Goal
Prove, with the stock, unmodified git-ai CLI at the pinned commit, that a developer can log in to our server, commit AI-assisted code, and that a second developer on a fresh machine sees the same AI attribution through `git-ai blame` and `git-ai stats`. This is the first time the independently built pieces run together: compose stack (T02), schemas (T04), queue (T05), compat (T06), api skeleton (T08), harness (T09), web login (T10), device flow (T11), keys and auth (T12), web shell (T13) and notes (T14).

## Read first
- SPECS.md §4 (IDN) and §5 (NOT) for every ID in "Verifies"; §24 (PLT-012, PLT-015).
- 09 (all, including §10), 08 "How to hand out a task" and "Skeleton-first rule".
- 06 M1 and M2 acceptance criteria.
- 05 §2 (OAuth), §5 and `docs/reference/notes-backend-spec.md` §9 (conformance checklist).
- Task files T09–T14, sections "Interfaces you provide" and "Hand-off notes".
- AGENTS.md "Integrator rules".

## Context
- Integration agents don't build features. They wire, configure, run scenarios, and fix only integration defects: wrong config, mismatched field names, missing registration. Anything that changes a task's behaviour goes back to that task's owner as a bug report (see "Rules and edge cases").
- The CLI reads `~/.git-ai/config.json`; `api_base_url` in that file beats the env var. The CLI panics on non-HTTPS OAuth, so everything runs behind the Caddy TLS proxy with the mkcert CA trusted inside the e2e container (T02, T09).
- `notes_backend.kind` must be `http` so notes go to the server, not to `refs/notes/ai`.
- CLI access tokens are HS256 JWTs (09 §10 B1); refresh returns a new access token and the same refresh token (no rotation, IDN-018). Access tokens last 3600 s (IDN-019).
- The compose stack runs migrations through its one-shot `migrate` service (`node server/packages/api/dist/main.js migrate`, 09 §5.0) before api and worker start (T02).
- Task-runner targets are defined in T01: `task stack:test` (build images and start the full test stack), `task stack:down` (stop and delete volumes), `task test:e2e -- <pytest args>`. There is no `task build`, `task up` or `task down`.

## You own
- `tests/e2e/test_I1_*.py`
- `tests/e2e/tools/route_audit.py`
- `docs/integration/I1-report.md` (create `docs/integration/` if missing)
- Minimal integration fixes in any file, each listed in the report with the owning task.

## Interfaces you consume
Everything in 09 §4.2 owned by T08, T10, T11, T12, T14; fixtures in 09 §8.2 (`stack`, `dev_user`, `bare_remote`, `fake_agent`, `clock`, `wait_for`, `pg_query`, `ch_query`).

## Steps
1. Merge order check: confirm T01–T14 are on `main`. Run `pnpm install --frozen-lockfile && pnpm -r build` (`tsc -b`; the native addon builds with `pnpm --filter @gitai/native build`) and fix only build-level breakage (missing registration line, missing export in an `index.ts`).
2. Start the stack: `task stack:down && task stack:test` (`APP_ENV=test`, `DEV_AUTH=1` from `deploy/compose/.env.test`). Confirm the `migrate` service exited 0 (`docker compose -f deploy/compose/compose.yaml --env-file deploy/compose/.env.test ps -a migrate`), `GET https://gitai.localtest.me/healthz` returns 200 and `/readyz` returns 200 (Postgres, ClickHouse and Blob reachable).
3. Write `tests/e2e/tools/route_audit.py`: it requests every route in 09 §4.2 and §10 F1 with a minimal valid request and lists the ones that return 501, grouped by owner. Run it; routes owned by T10, T11, T12 and T14 must not return 501. Routes owned by later tasks may.
4. Write and run the scenarios below.
5. Run the notes conformance checklist (`docs/reference/notes-backend-spec.md` §9) as parametrized tests in `tests/e2e/test_I1_conformance.py`.
6. Write `docs/integration/I1-report.md`: what passed, defects found (owner task, symptom, fix or open), timings, the UNVERIFIED items from 05 that were exercised and their outcome (CMP-012).

## Scenarios to automate (`tests/e2e/test_I1_scenarios.py`)
| Test | Steps | Expected |
|---|---|---|
| `test_I1_device_login` | `dev_user("alice@acme.test")`; run `git-ai login` with the harness approving the device code through `POST /v1/device/{user_code}/approve` | CLI exits 0; `git-ai whoami` prints alice's email (decoded from the JWT, IDN-016); one active `oauth_tokens` row for alice |
| `test_I1_token_refresh` | set `clock` 2 hours ahead (past the 3600 s access lifetime); run a CLI command that uploads (commit with git-ai running) | the upload succeeds without prompting; the stored refresh token hash is unchanged (no rotation); a request with the old, expired access token gets 401 |
| `test_I1_revoked_key_401` | create an org key with scope `notes:write` via `POST /v1/api-keys` (admin session), revoke it with `DELETE /v1/api-keys/{id}`, call `POST /worker/notes/upload` with it | 401 |
| `test_I1_cross_machine_attribution` | alice: `bare_remote("acme/alpha")`, clone, `fake_agent` writes 20 lines, alice adds 5 lines by hand, commit, push; bob (fresh `HOME`): clone, `git-ai blame <file>` and `git-ai stats --json HEAD` | bob's blame shows the 20 lines attributed to alice's session; `stats` reports 20 AI and 5 human added lines; server `notes` has exactly one row for the SHA |
| `test_I1_human_only_commit_has_note` | alice commits 10 human lines, no agent | a note exists on the server for that SHA with no attestations (D38) |
| `test_I1_replay_idempotent` | re-send alice's last notes upload batch byte for byte | response 200; `note_versions` count unchanged |
| `test_I1_note_arrived_enqueued` | after alice's commit | a `jobs` row `kind='note_arrived'` with `dedupe_key='note:<sha>'` exists |
| `test_I1_raw_archive_written` | after any notes upload | a `raw_batches` row `kind='notes'` and the blob exists in Azurite under `raw/{org_id}/notes/` (09 §10 G36 item 10) |
| `test_I1_web_session` | `POST /auth/dev-login {"email": "carol@acme.test", "name": "Carol", "role": "manager", "teams": ["payments"]}` (09 §10 B3), then `GET /v1/session` | `SessionInfo` (09 §10 G36 item 2) with `org.role = manager` in the default org, team `payments`, `org.per_person_views=false`, `pending=false` |
| `test_I1_logout_is_local` (IDN-038) | after `test_I1_device_login`: count the api's request log lines (`docker compose logs api`) and read alice's `oauth_tokens` row; run `git-ai logout`; count the log lines again; run `git-ai whoami` | no new api request appears in the log during `logout`; the `oauth_tokens` row (hashes, `revoked_at`) is unchanged; `whoami` reports not logged in (the CLI removed its local credentials) |
| `test_I1_personal_key_analyze_auth` | alice creates a personal key (scope `analyze:read`, 09 §10 B2); call `GET /api/cube/meta` with `x-api-key` | not 401 (Cube may still be a 501 stub at this point; 501 is acceptable, 401 is not) |

## Rules and edge cases
- If a scenario fails because a task doesn't meet its own Definition of done, open a defect for that task and stop; don't rewrite its logic.
- Allowed integration fixes: env and config values, compose wiring, registering a handler or route that the owner forgot, renaming a JSON field to match 09 when the task file and 09 disagree (09 wins).
- Record every fix in the report with file, line and owner.

## Sign-in without the Entra directory (09 §10 G35)
- `test_I1_oidc_second_provider`: T09's `org` fixture seeds, by SQL (09 §10 G36 item 19; T47 and T48 merge after I1), the mock OIDC provider row in `oidc_providers`, a `manual` org `initech` using it, and a membership for `pat@initech.test` (an invite). pat signs in through `oidc_login`, logs in the stock CLI through the device flow and uploads a note, which is stored under `initech` (IDN-042, IDN-044, ORG-016).
- `test_I1_org_isolation`: alice (default org) calls `GET /v1/session` and a `/v1/*` read with `X-Gitai-Org: initech` → 403 `org_forbidden` (ORG-003).
- `test_I1_discover`: unknown email → `{methods: ["email_code"]}` and no Mailpit message (IDN-043).
- `test_I1_superuser_by_email`: `GET /v1/session` lists `superuser` for root (ORG-025).

## Azure-free run (09 §10 G38)
- `test_I1_runs_without_azure`: the whole I1 suite runs on the test stack with no Azure credentials, `EGRESS_PROFILE=test`, and `test_T09_no_real_egress` passing in the same run (OPS-020).

## Carried over from PR #3 (09 §10 G43)
- Run every T02 README check on Linux in your own environment and record the commands and output in `docs/integration/I1-report.md`. CI doesn't run them, and the last Linux run predates `host-ports`. Copy the macOS run pasted in PR #3 into the report as the macOS record; it was made on the files that were merged. If T02's files have changed since, say so in the report: the owner reruns the checks on a Mac. A failure is a defect against T02 (09 §10 G44 item 1, G47 item 3).
- A host-port check that only opens a connection (`nc -z`) proves the forwarder listens, not that the target is up (09 §10 G47 item 1); make a real request where the target exists.

## Definition of done
- [ ] All tests listed in "Scenarios to automate" and the conformance tests exist.
- [ ] `task test:e2e -- -k I1` passes 3 runs in a row, each on a clean stack (`task stack:down && task stack:test` before each run).
- [ ] Notes conformance checklist: every item passes.
- [ ] `uv run --group e2e python tests/e2e/tools/route_audit.py` shows no 501 on routes owned by T10–T14.
- [ ] `docs/integration/I1-report.md` committed with zero open defects marked "blocking"; it lists the requirement IDs in "Verifies" with pass or fail.

## Out of scope
Metrics, transcripts, OTel, GitHub, dashboards.

## Hand-off notes
Record in the report: the exact `config.json` and env used by the e2e developers (I2 reuses them), any flaky steps and their cause, and the time a full I1 run takes.

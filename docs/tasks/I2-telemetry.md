# I2 — Integration checkpoint: telemetry

> Incorporates 09 §10 amendments: B2, C1, C2, C3, C4, C5, F5, G33, G34, G35, G36, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M3 exit |
| Runs after | I1 passed; T15–T21 merged (wave 7 complete, plus T44 and T45 where available) |
| Blocks | I3 |
| Verifies | ORG-014, OTL-020, ING-001, ING-002, ING-003, ING-005, ING-006, ING-007, ING-010, ING-011, ING-012, ING-013, ING-015, TRN-001, TRN-003, TRN-004, TRN-005, TRN-009, TRN-010, TRN-011, TRN-012, OTL-001, OTL-002, OTL-003, OTL-004, OTL-008, OTL-009, OTL-012, OTL-013, OTL-014, OTL-017, CMP-004, CMP-005, CMP-013 (partly: large commits), CMP-014 (partly: metrics), NFR-009, PRV-014, PRV-017, CMP-012 |
| Size | M |
| Branch | `integration/I2` |

**Goal:** Prove that everything a developer machine sends arrives correctly and safely: metrics, logs, transcripts (with exclusion and access rules), OTel, releases, CAS/bundles, and that raw upload copies can be replayed.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:e2e -- -k "I1 or I2"` passes 3 runs in a row on a clean stack, the session-id answer is in the report and copied into 02, and `docs/integration/I2-report.md` lists zero blocking defects.

## Goal
Prove that everything a developer machine sends arrives correctly and safely: git-ai metrics and logs (T16), transcripts with exclusion and access rules (T17), Claude Code OTel through the api OTLP proxy (default, T19) and the collector into the fact views (T18), with per-user OTel tokens (T19), the releases endpoint and client config kit (T20), the dormant CAS/bundles endpoints (T21), and that raw upload copies can be replayed (T15).

## Read first
- SPECS.md §6 (ING), §7 (TRN), §8 (OTL), §9 (CMP-004, CMP-005), §18 (PRV-014, PRV-017) for every ID in "Verifies".
- 09 §3.4, §3.6, §4.2, §8, §10 C1–C5, F5; 06 M3; 07 §2.1 (M06) and §2.4 (M30).
- 01 F3, F6, F7; 02 D12, D25, D34, D41, D50, D51, D52.
- Task files T15–T21 "Hand-off notes"; `docs/integration/I1-report.md`.

## Context
- The recorded Claude Code OTLP fixture is `tests/fixtures/otel/claude-code-session.jsonl` (one OTLP-JSON request per line), with variants `claude-code-with-content.jsonl` and `codex-cli-session.jsonl` (T18). If they are missing, record them now (Claude Code with telemetry pointed at the stack, content flags off) and report the gap against T18.
- The question "does OTel `session.id` equal git-ai `external_session_id`?" (06 M3) is answered by T18 or T16 in their hand-off notes. Per 09 §10 F5 the integrator verifies it here and copies the answer into `docs/02-decisions.md`.
- Prompt exclusion (D25) happens before the raw archive (09 §10 C1): raw copies never hold prompts from excluded repos. The pattern syntax is an open question in SPECS ING-011; use the syntax T17 documents.
- CAS and bundles require authentication (09 §10 C3), a deliberate deviation from 05.
- Task-runner targets come from T01: `task stack:test`, `task stack:down`, `task test:e2e -- <pytest args>`.

## You own
- `tests/e2e/test_I2_*.py`
- `docs/integration/I2-report.md`
- The session-id answer line in `docs/02-decisions.md` (09 §10 F5)
- Minimal integration fixes, listed in the report.

## Interfaces you consume
Routes in 09 §4.2 owned by T15–T21; fixtures in 09 §8.2; `mint-otel-token` (T19, `node server/packages/api/dist/main.js mint-otel-token --shared --days 1`; see "TypeScript notes and open questions").

## Steps
1. `task stack:down && task stack:test`. Re-run `task test:e2e -- -k I1` (must still pass).
2. Route audit (`uv run --group e2e python tests/e2e/tools/route_audit.py`): no 501 on routes owned by T15–T21.
3. Automate the scenarios below.
4. Verify the session-id question with a real Claude Code session if available; otherwise with the recorded fixture plus the matching git-ai SessionEvents. Record the answer in the report and copy it into 02.
5. Write `docs/integration/I2-report.md`, including the UNVERIFIED items from 05 that were exercised and their outcome (CMP-012).

## Scenarios (`tests/e2e/test_I2_scenarios.py`)
| Test | Steps | Expected |
|---|---|---|
| `test_I2_committed_matches_stats` | alice: agent writes 30 lines, she edits 5 of them, commit | `fact_committed` rows for the SHA whose `ai_additions` and `ai_accepted` equal `git-ai stats --json HEAD` |
| `test_I2_checkpoint_rows` | same session | `fact_checkpoint` rows with `kind='ai_agent'`, one per file per checkpoint, `lines_added` > 0 |
| `test_I2_large_commit_no_committed` | commit 7,000 added lines | a note exists; no `fact_committed` row for that SHA (05 §0 F7); nothing errors |
| `test_I2_metrics_batch_partial_error` | post a batch with one malformed event | 200; the response lists the one per-event error; the other events are stored |
| `test_I2_metrics_replay_idempotent` | resend a batch 3 times | no duplicate rows (`FINAL` counts unchanged after the first) |
| `test_I2_transcript_stored_and_owner_only` | alice's session events uploaded; alice, bob and an admin request `GET /v1/sessions/{session_key}/transcript` | alice 200, bob 403, org admin 200 and an `audit_log` row `transcript.read`; a platform superuser 200 with an audit row in alice's org; a platform analyst 403 (09 §10 G34 item 10) |
| `test_I2_prompt_exclusion` | set `prompt_exclusion_patterns` (via `PUT /v1/admin/settings/prompt_exclusion_patterns`, or SQL if T40 isn't merged) to match `acme/secret-repo`; session in `acme/secret-repo` | transcript events stored with `raw_json` null; metadata present |
| `test_I2_exclusion_before_archive` | same upload | the archived blob under `raw/{org_id}/metrics/` for that batch has a null SessionEvent payload (09 §10 C1) |
| `test_I2_otel_fixture_to_facts` | with no extra org present (the `org` fixture deletes its org on teardown, 09 §10 G39 item 8), post `claude-code-session.jsonl` with the pilot token to `/v1/otlp/v1/metrics` and `/v1/otlp/v1/logs`; the proxy stamps the default org | 2xx; rows in `fact_edit_decisions` and `fact_cc_cost`; no prompt-like attributes anywhere in `otel_logs` |
| `test_I2_otel_identity_from_token` | post `claude-code-session.jsonl` with alice's OTel token (from `POST /v1/otel/token`) and `user.email` rewritten to bob's | rows carry alice's email; none carry bob's (OTL-020, default `proxy` mode) |
| `test_I2_otel_org_from_home` | T09's `org` fixture seeds `globex` by SQL (09 §10 G36 item 19); erin (home Globex) posts the fixture through the proxy | rows carry Globex's `gitai.org_id` (ORG-014); proxy mode only |
| `test_I2_pending_otlp_held` | a pending person (dev-login with `pending_org`) posts OTLP through the proxy | 2xx; a held batch under `raw/pending/{person_id}/`, no rows in `otel_*` (09 §10 G35 item 8) |
| `test_I2_otel_content_stripped` | post `claude-code-with-content.jsonl` | stored without the `prompt` and `tool_input` attributes |
| `test_I2_unknown_tool_quarantined` | post `codex-cli-session.jsonl` | rows only in `otel_quarantine.*`; an `otel_sources` row `pending` after discovery runs; none in `fact_*` |
| `test_I2_quarantine_replay` | onboard `codex-cli` with an allow-list via `POST /v1/platform/otel-sources/codex-cli/onboard` as a platform superuser (T47, 09 §10 G36 item 12; or enqueue `otel_quarantine_replay {service_name}` directly if T47 isn't merged) | rows move to the main tables with only allow-listed attributes; quarantine rows deleted |
| `test_I2_user_token` (skip with a reason if T19's prototype failed) | the helper obtains a token for alice; send OTLP with it and a forged `user.email=bob@acme.test` | stored rows attribute to alice |
| `test_I2_raw_replay` | delete one batch's rows from ClickHouse; `POST /v1/admin/raw/replay` (admin session) for that hour | rows restored exactly once |
| `test_I2_releases_pinned` | `GET /worker/releases`; download `SHA256SUMS` and `install.sh` for `latest` | every channel reports `GITAI_PINNED_VERSION`; checksums verify (CMP-004, CMP-005); no credentials needed |
| `test_I2_cas_bundles_contract` | upload a CAS object and a bundle per 05 §6–7 with credentials, then without | with credentials the responses match 05; without, 401 (09 §10 C3) |
| `test_I2_client_install_tracked` | after alice's uploads | a `client_installs` row for her install with git-ai version and OS (ING-015) |

## Rules and edge cases
As in I1: wire and configure; send behaviour defects back to the owning task.

## Definition of done
- [ ] All tests listed in "Scenarios" exist.
- [ ] `task test:e2e -- -k "I1 or I2"` passes 3 runs in a row, each on a clean stack.
- [ ] The session-id equality answer is in the report and in `docs/02-decisions.md`.
- [ ] `docs/integration/I2-report.md` committed with zero blocking defects; it lists the IDs in "Verifies" with pass or fail.

## Out of scope
GitHub, attribution facts, dashboards.

## Hand-off notes
Record ingest throughput observed (events/s), the OTel fixture paths, which OTLP mode ran (`proxy` by default) and whether per-user OTel tokens are enabled (D51, D62) for later checkpoints.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- `mint-otel-token` was a Rust binary (`src/bin/mint-otel-token.rs`) in T19. 09 does not list it as a `main.ts` subcommand (09 §5.0 only names `migrate`). Suggested default: T19 provides it as a `commander` subcommand of `@gitai/api` `main.ts` with the same flags, so the command above works. If T19 ships it differently, use T19's command and record it in the I2 report.
- **Audit 2026-12-02: RESOLVED.** `mint-otel-token` is listed in 09 §5.0 as a `main.ts` subcommand owned by T19.

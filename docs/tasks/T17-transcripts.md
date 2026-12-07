# T17 — Transcript store and transcript read API

> Incorporates 09 §10 amendments: A1, A8, C1, C2, G34, G35, G36, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M3 |
| Wave | 7 |
| Size | M |
| Depends on | T16 |
| Blocks | T36, T40, T41, T48 |
| Implements | TRN-001, TRN-002, TRN-003, TRN-004, TRN-005, TRN-006, ING-011 (partly: excluded rows stored without content), PRV-019 (partly), PRV-005 (partly: the transcript read check) |
| Branch | `task/T17-transcripts` |

**Goal:** store SessionEvent transcript lines in `fact_session_events`, de-duplicated, with content dropped for excluded repos; record the session owner; serve `GET /v1/sessions/{session_key}/transcript` to the owner, the session org's admins or a platform superuser only (not analysts), audit-logging every read by someone other than the owner.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` (includes `t17_transcripts`) and `task test:e2e -- -k T17` exit 0, and no `raw_json` appears in any log statement.

## Goal
Agent session transcripts reach the server as SessionEvent (e=5) metrics events: one raw transcript line per event, with secrets already redacted by the client. T16 decodes them, applies the prompt-exclusion list and hands them to this task's writer. This task stores them in `fact_session_events`, de-duplicated; stores excluded events with metadata only (D25); records which person owns each session; and serves a transcript to the session owner, the org's admins or a platform superuser only, logging every read by someone other than the owner (D41, D63).

## Read first
- SPECS.md §7 (TRN-001 to TRN-006), §6 ING-011, §18 PRV-019.
- `05-client-api-contract.md` §3.3–§3.4 **e=5 SessionEvent** (positions and attributes), §0 F2 (session ids), §1.4 (client-side exclusion is a no-op at the pinned commit).
- `04-data-model.md` §3.1 `fact_session_events`; `tasks/T04-schemas-migrations.md` DDL of `fact_session_events` and `note_sessions`.
- `09-build-contracts.md` §4.2 (`GET /v1/sessions/{session_key}/transcript`), §4.4 `Transcript`, §5.1 settings (`retention_days.transcripts`), §5.2 `policy.canReadTranscript`, §5.9, §9, §10 C1, C2, §10.8.
- `tasks/T16-metrics-ingest.md` "Interfaces you provide" (the `session_events.write` signature you implement, `SessionEventInput.excluded`).
- `02-decisions.md` D12, D25, D41, D42.

## Context
**SessionEvent (e=5) values**: pos 0 `raw_json` (any JSON value; for Claude Code one `.jsonl` line; `null` when T16 excluded it), pos 1 `external_event_id` (Claude `uuid`, may be absent), pos 2 `external_parent_event_id` (`parentUuid`), pos 3 `external_tool_use_id`. Attributes: 24 `session_id` (`s_` + 14 hex), 20 `tool`, 23 `external_session_id`, 27 `external_parent_session_id`, 26 `parent_session_id`, 1 `repo_url`, 25 `trace_id`. `t` is the transcript event's own timestamp.

**Table (T04)**: `fact_session_events(org_id, event_ts, received_at, person_id, session_id, external_session_id, parent_session_id, external_parent_session_id, tool, repo_url, event_key, external_event_id, external_parent_event_id, external_tool_use_id, trace_id, excluded, raw_json)`, `ReplacingMergeTree(received_at) ORDER BY (org_id, session_id, event_key)`. Your migration adds `event_hash` (and re-asserts `person_id`, `excluded` with `IF NOT EXISTS`, 09 §10 C2).

**Dedupe (TRN-002)**: the client may re-send events. `event_key` = `external_event_id` when present, else `"h_" + event_hash` (T16's hash), so events without an id still dedupe. (T04's hand-off note says "else `trace_id`"; SPECS TRN-002 and this file use the event hash, because one `trace_id` can cover several lines.)

**Exclusion (D25)**: T16 applies the exclusion list before archiving and sets `SessionEventInput.excluded = true` when position 0 is null. You store such events with `raw_json = ''` and `excluded = 1`; metadata is kept. You do not read the exclusion settings yourself.

**Owner (TRN-006)**: the person who produced the session. At ingest: `person_id` from the `SessionEventInput` (T16 fills it from the developer's OAuth token or, for service keys, from the author email). At read time, the owner is `any(person_id)` of the session's rows; if every row has `person_id` NULL, fall back to `note_sessions.human_author` for that `session_key` (resolved to a person through `person_emails`). With no owner at all, only the org's admins and platform superusers can read the transcript.

**Access (D41)**: `policy.canReadTranscript(principal, owner)`: owner, org admin of the session's org, or platform superuser (09 §10 G34 item 10), regardless of `per_person_views` and of the manager role. Anyone other than the owner who reads causes an `audit_log` row `action='transcript.read'`, `target=session_key`, in the session's org. Members, managers and platform analysts who aren't the owner get `403 forbidden`. Service and personal-key principals can't use this route (it is web-session only).

**Multiple orgs (09 §10 G34, D63).** Transcripts and sessions belong to the uploader's home org. Access: owner, that org's admins and platform superusers (audit-logged).

**Onboarding without directory sync (09 §10 G35, D64).** Transcript and session uploads from a `pending` principal go through `pending.hold`; nothing is ingested (ORG-021).

## You own
- `server/packages/api/src/ingest/session_events.ts` (replace T16's stub body; keep the signature)
- `server/packages/api/src/routes/transcripts.ts` (replace T08 stub)
- `server/migrations/clickhouse/1701_session_events_person.sql`
- `server/packages/api/test/t17_transcripts.int.test.ts`, `tests/e2e/test_T17_transcripts.py`

## Interfaces you provide
```ts
// @gitai/api: src/ingest/session_events.ts, signature fixed by T16
export function write(stores: Stores, p: IngestPrincipal, events: SessionEventInput[]): Promise<void>;   // throws AppError
```
Route `GET /v1/sessions/{session_key}/transcript?limit=2000&offset=0` (`errorShape: "api"`) → `200 Transcript` (09 §4.4). `limit` default 2000, max 5000; `offset` default 0. Events ordered by `event_ts`, then `event_key`. Each event's `external_event_id` in the response is the stored `event_key`.

## Interfaces you consume
- T16: `SessionEventInput { index, event_hash, event_ts, attrs, values, repo_url, person_id, excluded }`.
- T12: `webPrincipal` and `org` (T08 resolvers), `policy.canReadTranscript` (09 §10 G36 item 1).
- T08: `AppError`, `defineRoute` (09 §4.1 error body).
- T06 (`@gitai/compat`): `claudeSessionKey`.
- T03: `audit.record`, `ch`, `Clock`, `db.withOrg`.
- T04: `fact_session_events`, Postgres `note_sessions`, `person_emails`.

## Steps
1. Migration `1701_session_events_person.sql`:
   ```sql
   ALTER TABLE gitai.fact_session_events ADD COLUMN IF NOT EXISTS person_id Nullable(UUID);
   ALTER TABLE gitai.fact_session_events ADD COLUMN IF NOT EXISTS excluded UInt8 DEFAULT 0;
   ALTER TABLE gitai.fact_session_events ADD COLUMN IF NOT EXISTS event_hash String DEFAULT '';
   ```
2. **Write the tests first** (the list in "Tests to write"); they fail against the stubs.
3. `session_events.write`:
   1. For each input build a row: `org_id, event_ts, received_at = clock.now(), session_id` (attr 24; if empty or missing, use `claudeSessionKey(external_session_id)` when `tool = "claude"`, else skip the event with a warning that names only its index), `external_session_id, parent_session_id, external_parent_session_id, tool, repo_url, event_key` (Context), `external_event_id` (pos 1 or `''`), `external_parent_event_id, external_tool_use_id, trace_id, person_id, excluded, event_hash`.
   2. `raw_json` = compact JSON string of pos 0 (`JSON.stringify` of the value handed over by the decoder), or `''` with `excluded = 1` when `input.excluded`.
   3. One INSERT for all rows (`ch.insertRows`; timestamps as `DateTime64(3)` millisecond strings). Errors → throw (T16 turns it into a 500 and the batch is retried).
4. Route handler:
   1. `webPrincipal` required (401 otherwise).
   2. Owner: `SELECT any(person_id) FROM gitai.fact_session_events FINAL WHERE org_id = {org:UUID} AND session_id = {key:String} AND person_id IS NOT NULL`. If the session has no rows at all → `404 not_found`. If it has rows but no person: `SELECT human_author FROM note_sessions WHERE org_id = $1 AND session_key = $2 AND human_author IS NOT NULL LIMIT 1`; take the email inside `<…>` (or the whole value if it has no angle brackets), lowercase it, and look up `person_emails.person_id`; otherwise the owner is `null`.
   3. `policy.canReadTranscript(p, owner)` with the session's org from the `org` resolver; false → `403 forbidden`. Reader not the owner (org admin or platform superuser) → `audit.record(tx, org, actor, "transcript.read", session_key, {"owner": owner})` before returning data.
   4. Query rows with `FINAL`, ordered, with `LIMIT {limit:UInt32} OFFSET {offset:UInt32}`. Map each to `{event_ts, external_event_id: event_key, kind, raw_json}`:
      - `raw_json` = parsed JSON, or `null` when `excluded = 1` or `raw_json = ''`.
      - `kind` = the `type` field of the parsed JSON when it is a string (Claude lines have `type` = `user`, `assistant`, `summary`, `system`…); else `"event"`; `"excluded"` when excluded.
   5. Response: `{session_key, agent: any(tool), repo_url: any(repo_url) or null, owner_person_id, events}`.
5. Use parameterised ClickHouse queries (`query_params` of `@clickhouse/client`); never format user input into SQL. Validate `limit` and `offset` with a zod schema on `schema.query`.
6. Run the tests and the Definition of done commands; fix until they pass.

## Rules and edge cases
- Every ClickHouse timestamp column is `DateTime64(3, 'UTC')` (09 §3.4; T04). Write timestamps with millisecond precision (the same formatter T16 uses); never second-resolution `DateTime`. Read them back as ISO-8601 UTC strings in the response.
- Never log `raw_json`, not even at debug level.
- Exclusion applies at ingest only; changing the pattern list does not rewrite stored rows. Replay (T15) re-ingests the already-filtered archive (09 §10 C1).
- `retention_days.transcripts` is enforced by T41, not here.
- Subagent sessions have `parent_session_id`; they are separate sessions with their own key.
- `limit`/`offset` outside bounds → `400 invalid_request`.

## Tests to write
Integration (`server/packages/api/test/t17_transcripts.int.test.ts`; run with `pnpm --filter @gitai/api exec vitest run test/t17_transcripts.int.test.ts`). Test case names are unchanged from the Rust-era file; put the requirement ID in the title or a comment:
1. `stores_claude_lines`: 3 SessionEvent inputs from `tests/fixtures/metrics/session_events_claude.json` → 3 rows; `raw_json` equals the compact JSON of pos 0; `person_id` = the uploader; `external_parent_session_id` filled from attr 27.
2. `dedupe_resend`: write the same 3 inputs three times → `count() FINAL = 3`.
3. `dedupe_without_event_id`: 2 inputs lacking pos 1 with different `event_hash` → 2 rows with `event_key` starting `h_`; re-send → still 2.
4. `excluded_input_stored_without_content`: an input with `excluded = true` → `raw_json=''`, `excluded=1`, `session_id`, `event_key` and `tool` set.
5. `owner_reads`: owner (member) → 200 with events in order; `kind` = `user`/`assistant`.
6. `non_owner_member_forbidden`: → 403 `{"error":{"code":"forbidden",…}}`.
7. `non_owner_manager_forbidden_with_flag_on`: set `per_person_views = true`; a manager who isn't the owner → 403.
8. `admin_reads_with_audit`: admin non-owner → 200 and exactly one new `audit_log` row `transcript.read` naming the session.
8a. `superuser_reads_with_audit` (D63): platform superuser non-owner → 200 and one `transcript.read` audit row in the session's org.
8b. `analyst_forbidden` (D63): platform analyst → 403.
8c. `other_org_admin_forbidden` (ORG-003): admin of another org with `X-Gitai-Org` set to their own org → 404 or 403, never the transcript.
8d. `pending_upload_held` (ORG-021): a pending person's SessionEvent upload → no `fact_session_events` rows; a held batch exists.
9. `excluded_events_null`: owner reads a session from an excluded repo → every event has `raw_json: null`, `kind: "excluded"`.
10. `unknown_session_404`.
11. `owner_from_note_sessions`: rows with `person_id` NULL and a `note_sessions` row whose `human_author` is `Alice <ALICE@x.test>` linked to alice → `owner_person_id` = alice and alice can read it.
12. `pagination`: 5 events, `limit=2&offset=2` → events 3–4; `limit=6000` → 400.
13. `service_key_rejected`: `X-API-Key` without a session → 401.

E2E (`tests/e2e/test_T17_transcripts.py`, unchanged Python):
14. `test_claude_transcript_arrives` (06 M3 acceptance): a `fake_agent` session that writes a Claude-format transcript file under the dev's HOME (per upstream `src/streams/agents/claude.rs`) → wait → `GET /v1/sessions/{s_key}/transcript` as that dev returns ≥ 1 event with its `external_event_id`.
15. `test_excluded_repo_metadata_only`: add the dev's repo URL to `prompt_exclusion_patterns` via `PUT /v1/admin/settings/prompt_exclusion_patterns` (or directly in Postgres if T40 isn't merged), wait 61 s or move the test clock → new events have `raw_json: null`.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `task test:integration` exits 0 (includes `t17_transcripts`); for a quicker loop: `task stack:stores` then `pnpm --filter @gitai/api exec vitest run test/t17_transcripts.int.test.ts`.
- [ ] `task test:e2e -- -k T17` exits 0.
- [ ] `grep -rnE "log\.(info|debug|warn|error|trace)\(.*raw_json" server/packages/api/src` prints nothing.
- [ ] `clickhouse-client -q "SELECT excluded, count() FROM gitai.fact_session_events FINAL GROUP BY 1"` after the e2e run shows both values 0 and 1.
- [ ] `task migrate` applies `1701` on an empty database and again (no-op) on a migrated one.
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, no non-null assertions, no `any`, no unchecked casts outside tests).
- [ ] Hand-off notes filled in; the PR description lists the Implements IDs, and its Evidence block is the real, unedited output of the Definition-of-done commands above, run on a committed tree (never retyped or summarised).

## Out of scope
The prompt-exclusion matcher and its application (T16), the transcript page in the web app (T37 `/sessions/[key]`), the admin UI for the exclusion list (T40), retention deletes (T41), normalisation into `public_v1_normalized_events` (T35).

## Hand-off notes
- Columns used on `fact_session_events`: `person_id`, `excluded`, `event_hash`, `event_key`. T35's `public_v1_normalized_events` must skip `excluded = 1` content and apply the owner, org admin or platform superuser rule (09 §10 C5, G34 item 10). T41 deletes by `person_id` and by `event_ts` for retention.
- T04's hand-off says `event_key` falls back to `trace_id`; this task uses `"h_" + event_hash` (SPECS TRN-002). The integrator should align T04's DDL comment.
- The Blob `raw/` archive holds post-exclusion batches (09 §10 C1), so excluded prompts are never archived; non-excluded transcript lines stay in `raw/` for `retention_days.raw_uploads` (35 days).
- Sessions with no resolvable owner are readable by the org's admins and platform superusers only.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
1. **Shape of `SessionEventValues.raw_json`.** The write path stores `JSON.stringify` of position 0 as the decoder returned it. If `@gitai/compat` returns position 0 as a JS value built by a JSON parse, a transcript line containing an integer above 2^53 would not round-trip exactly. Why it matters: transcript fidelity (TRN-003). Suggested default: T06's decoder returns position 0 as the original JSON text of that value (a string) or as a lossless value; 09 §5.4 says only `{ [getterName]: JsonValue }`. Record in the hand-off which form T06 delivered and adjust step 3.2.
- **Audit 2026-12-02: ACCEPTED LIMIT (09 §5.4).** An integer above 2^53 inside JSON that reaches TypeScript through a JavaScript parse (transcript `raw_json`, CAS `content`, `DecodedEvent.raw`) may lose precision; the raw bytes are always archived unchanged, hashes of metrics events come from the original bytes, and a test expects a clean outcome (never a crash) for such input.

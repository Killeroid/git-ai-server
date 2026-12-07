# T16 — Metrics and logs ingest: decode, prompt exclusion, raw archive, typed facts

> Incorporates 09 §10 amendments: A1, A4, C1, C2, C4, G26, G34, G35, G36, G37, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M3 |
| Wave | 6 |
| Size | L |
| Depends on | T06, T12 |
| Blocks | T15, T17, T31, T35, T41, T44, T48 |
| Implements | ORG-021 (partly: metrics and logs), ORG-004 (partly: metrics routing), ING-019, ING-001, ING-002, ING-003, ING-004, ING-005, ING-006, ING-007, ING-008, ING-009, ING-010, ING-011, ING-012, ING-014, ING-015 (partly: metrics and logs; notes in T14), ING-016, ING-017, ING-018 (partly: doubled slash is T08), PRV-017 (partly: mechanism; admin edit in T40), CMP-002 (partly), CMP-003 (partly), CMP-014 (partly: metrics and logs), PRV-019 (partly), NFR-007 (partly: metrics and logs upload), NFR-009 (partly: archives metrics and logs uploads before acknowledging), IDN-003 (partly: links git-ai event emails) |
| Branch | `task/T16-metrics-ingest` |

**Goal:** accept the stock git-ai daemon's `POST /worker/metrics/upload` and `POST /worker/logs/upload` exactly as the client expects; apply the server-side prompt exclusion, archive the post-exclusion batch to Blob, then write raw and typed ClickHouse rows idempotently before acknowledging.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` (includes `t16_metrics`) and `task test:e2e -- -k T16` exit 0, and re-posting every fixture leaves all `FINAL` counts unchanged.

## Goal
The stock git-ai daemon uploads usage events to `POST /worker/metrics/upload` and diagnostics to `POST /worker/logs/upload`. This task accepts both exactly as the client expects (05 §3, §4). For metrics it decodes the batch, applies the server-side prompt exclusion (D25) so that SessionEvent payloads of excluded repos are emptied, archives the canonical post-exclusion batch to Blob before writing anything else (D52, 09 §10 C1), stores every event in `gitai_events_raw`, and writes typed fact rows for Committed, Checkpoint, AgentUsage, TokenUsage and RewriteCommitted. SessionEvent rows (transcripts) are handed to T17's writer. The ingest must be idempotent because the client re-sends whole batches and T15 replays archived ones.

## Read first
- SPECS.md §6 (ING-001 to ING-018), §9 CMP-002, CMP-003, CMP-014, §18 PRV-017, PRV-019.
- `05-client-api-contract.md` **§3 entirely** (envelope, attributes, event ids, value positions, responses and status handling), **§4** (logs), §1.2–§1.4, §0 F5, F7.
- `04-data-model.md` §3.1 (ClickHouse tables), §1.6 (`client_installs`).
- `09-build-contracts.md` §3.4 (who writes which ClickHouse table), §3.6, §5.0 (integers: u64 values are strings, never `JSON.parse` a metrics body), §5.1 (`RawArchive`, `ch` helper, settings), §5.4 (`decodeMetricsBatch`, `normalizeRepoUrl`, `urlKey`, `canonicalJson`), §5.9 (`defineRoute`, `rawBody`), §9, §10 C1, C2, C4, §10.8 (TS1 to TS9).
- `tasks/T04-schemas-migrations.md` "The ClickHouse schema" (the exact DDL of every table you write) and `tasks/T06-gitai-compat.md` "Interfaces you provide" (`DecodedEvent.event_hash`, `DecodedEvent.raw`, `pos`).
- `07-metrics.md` M06 (what `fact_committed` is used for), M11–M13.

## Context
**Envelope** (05 §3.1): `{"v":1,"events":[{"t":<u32 unix s>,"e":<u16>,"v":{"0":…,"1":…},"a":{"0":"1.7.6","24":"s_…"}}]}`. Sparse positional maps: key absent = not set; `null` = explicit null; unknown positions are ignored; wrong-typed values are treated as not set. `@gitai/compat`'s `decodeMetricsBatch(body: Uint8Array)` already applies these rules (it parses the bytes in Rust, so `u64` values arrive as decimal strings) and returns `DecodedBatch { events, errors: { index, error }[] }`; every `DecodedEvent` carries `event_hash` and `raw` (the original event object). **The body is passed to the decoder as the received bytes; this task never `JSON.parse`s a metrics body to decode it (09 §5.0, §10.8 TS5).**

**Response** (05 §3.5): `200 {"errors":[{"index":<number>,"error":"<msg>"}]}`; `errors` is **required** (use `[]`). The client's reaction:

| Reply | Client |
|---|---|
| 200, `errors: []` | all delivered |
| 200 with indices | those rows **permanently dropped**; others delivered |
| 200 with any `index >= events.len()` | whole batch retried |
| 400 / 401 / 500 / network | whole batch retried (row-level retries after 300 s, 1800 s, 7200 s, 21600 s, 43200 s, 86400 s; at most 6 attempts, about 2 days in total) |

So: report an index only for an event that can never be stored (it would fail identically forever). Storage failures → `500` (retry), never per-event errors.

**Batch sizes**: ≤ 1000 events per request (awaited flush), 250 in background drain, ≤ 16 requests per 3 s. Body limit: 64 MB (D55).

**Event ids** (05 §3.3): 1 Committed, 2 AgentUsage, 3 InstallHooks, 4 Checkpoint, 5 SessionEvent, 6 OtelTrace, 7 RewriteCommitted, 8 DaemonIngestAnomaly, 9 TokenUsage. Unknown ids: store in `gitai_events_raw` only, no error.

**Attributes** used here (05 §3.2): 0 `git_ai_version`, 1 `repo_url`, 2 `author` (`Name <email>`), 3 `commit_sha`, 4 `base_commit_sha`, 5 `branch`, 20 `tool`, 21 `model`, 23 `external_session_id`, 24 `session_id`, 25 `trace_id`, 26 `parent_session_id`, 27 `external_parent_session_id`, 30 `custom_attributes` (JSON string), 31 `pricing_catalog`.

**Committed (e=1)** positions: 0 human_additions, 1 git_diff_deleted_lines, 2 git_diff_added_lines, 3 tool_model_pairs (string[], index 0 = `"all"`, others `"tool::model"`), 5 ai_additions (u32[] parallel to 3), 6 ai_accepted (u32[]), 10 first_checkpoint_ts, 11 commit_subject, 12 commit_body, 13 authorship_note, 14 hunks (JSON string), 15 author_ts, 16 commit_ts, 17 patch_id, 18 commit_source.

**Checkpoint (e=4)**: 0 checkpoint_ts, 1 kind (`human`, `ai_agent`, `ai_tab` or `known_human`), 2 file_path, 3 lines_added, 4 lines_deleted, 5 lines_added_sloc, 6 lines_deleted_sloc, 7 external_tool_use_id, 8 edit_kind, 9 checkpoint_type, 10 attribution_recovery_metadata. Counts are **deltas since the file's previous checkpoint** (05 §0 F7).

**TokenUsage (e=9)**: 0 bucket_ts, 1 input_tokens, 2 output_tokens, 3 cache_read_tokens, 4 cache_write_tokens, 5 total_tokens, 6 reasoning_output_tokens, 7 est_cost_micro_usd, 8 credits (reserved, not stored), 9 message_count, 10 emitted_seq, 11 speed, 12 speed_inferred, 13 cache_write_1h_tokens, 14 long_context_input_tokens, 15 long_context_output_tokens, 16 long_context_cache_read_tokens, 17 long_context_cache_write_tokens, 18 long_context_cache_write_1h_tokens, 19 transcript_cost_micro_usd. **Upsert key: (session_id attr 24, model attr 21, speed pos 11, bucket_ts pos 0); keep the highest `emitted_seq`; replace all values.** T04 makes the table `ReplacingMergeTree(emitted_seq)` with that key, so you only insert. Token counts and micro-USD values are `u64` and stay decimal **strings** from the decoder to the ClickHouse insert (never `Number(...)`).

**RewriteCommitted (e=7)**: positions 0–14 like Committed but 15 = operation_kind, 16 = original_commit_shas (different meaning from Committed 15/16). Off in release builds; implement anyway.

**SessionEvent (e=5)**: pos 0 is the raw transcript line. It is stored only in `fact_session_events` (T17), where owner-only access (D41) and transcript retention (D42) are enforced. In `gitai_events_raw` you store the e=5 row with position `"0"` set to `null` so the 400-day raw table never holds transcript text.

**Prompt exclusion (D25, 09 §10 C1)**: setting `prompt_exclusion_patterns` (09 §5.1, default `[]`) is a list of glob patterns matched case-insensitively against the event's normalised `repo_url` (`normalizeRepoUrl(attr 1)`), where `*` matches any characters including `/` (e.g. `https://github.com/acme/secret-*`, `*/payments-*`). For a SessionEvent whose repo matches, set position `"0"` to `null` in the batch **before** archiving it; metadata (positions 1–3, attributes) is kept. An event is also excluded when its URL resolves (through `repos.url_key` or `repo_aliases`, the same lookup as ING-017) to an org repo whose `url_normalized` matches, so a personal fork of an excluded repo is caught once `repo_sync` has recorded the alias (09 §10 G26, D55). With several orgs, an event whose repo is known is excluded by that repo's org list only; an event with no known repo uses the uploader's org list (09 §10 G37 item 7). Events with no `repo_url` are never excluded. The client's own exclusion setting is a no-op at the pinned commit (05 §0 F1), so this server-side step is the only control. You own the matcher (`@gitai/core` `exclusion`); T17 and T40 use it.

**Who is the person (ING-016):** `user` principal → its `person_id`. `service` principal → parse attr 2 `author` (`Name <email>`), look up `person_emails` by lowercase email; else NULL. Also record unknown author emails into `person_emails(email, person_id NULL, source 'git')` (deployment-level, no `org_id`, 09 §10 G34 item 2; `ON CONFLICT DO NOTHING`) so admins can merge them (04 §1.1).

**Which repo (ING-017):** `repo_url` (attr 1) as sent. `(repo_id, org_id)` = T23's `resolveRepoUrlAny(url)` (09 §10 G36 item 11: `repos.url_key` then `repo_aliases.url_key`, deployment-wide); null if unknown (repos may be synced later; T35 also joins by `repo_url`). Cache lookups for 60 s in memory.

**Idempotency (ING-010):** every event's `event_hash` is the T06 value `DecodedEvent.event_hash` = lowercase hex SHA-256 of `"{e}|{t}|{canonical(v)}|{canonical(a)}"` (T04 DDL comment), computed on the post-exclusion event. Live ingest and T15 replay therefore produce the same hash. Dedupe comes from the T04 table engines:

| Table | Engine (T04) | Dedupe key |
|---|---|---|
| `gitai_events_raw` | `ReplacingMergeTree(received_at)` | `(org_id, event_id, event_ts, event_hash)` |
| `fact_committed`, `fact_rewrite_committed` | `ReplacingMergeTree(received_at)` | `(org_id, commit_sha, tool, model)` |
| `fact_checkpoint` | `ReplacingMergeTree(received_at)` | `(org_id, session_id, checkpoint_ts, file_path, trace_id, event_hash)` |
| `fact_agent_usage` | `ReplacingMergeTree(received_at)` | `(org_id, event_ts, event_hash)` |
| `fact_token_usage` | `ReplacingMergeTree(emitted_seq)` | `(org_id, session_id, model, speed, bucket_ts)` |
| `cli_logs` | `ReplacingMergeTree(received_at)` | `(org_id, event_ts, event_hash)`; `event_hash` = lowercase hex SHA-256 of `canonicalJson` of the log event object as received |

**Multiple orgs (09 §10 G34, D63).** Route each event to an org (ORG-004): resolve `repo_url` through `repos` and `repo_aliases` across orgs (via `db.withPlatform` for the lookup only); a match → that repo's org for `Committed`, `RewriteCommitted` and `Checkpoint` events only; every other event, and any event with no match, → the uploader's home org or the API key's org (09 §10 G39 item 7). Archive the batch under the uploader's org; replay applies the same routing. Test `test_T16_events_routed_by_repo`.

**Onboarding without directory sync (09 §10 G35, D64).** For a `pending` principal upload (metrics and logs), call `pending.hold` after prompt exclusion instead of ingesting, and return the normal success body (ORG-021).

**Owner answers of 2026-10-30 (09 §10 G37, D65).** Prompt exclusion uses only the destination repo's org list when the event's `repo_url` resolves to a known repo, and the uploader's (or key's) org list otherwise; this replaces the "either org" rule.

## You own
- `server/packages/api/src/routes/metrics.ts` (replace T08 stubs for `/worker/metrics/upload` and `/worker/logs/upload`; both use `rawBody: true`, `errorShape: "cli"`)
- `server/packages/api/src/ingest/metrics.ts`, `server/packages/api/src/ingest/logs.ts`
- `server/packages/api/src/ingest/session_events.ts`: **create it only as a stub** if it doesn't exist (`export async function write(...): Promise<void> {}` with the signature below); T17 owns its body. If `ingest/index.ts` doesn't exist, create it as T14 "You own" describes.
- `server/packages/core/src/exclusion.ts` (the prompt-exclusion matcher), plus the registration line `export * as exclusion from "./exclusion.js";` (or the namespace-export form `core/src/index.ts` already uses) in `server/packages/core/src/index.ts` (09 §10 A4)
- `server/migrations/clickhouse/1601_*.sql` (only if needed, Steps 1)
- `server/packages/api/test/t16_metrics.int.test.ts`, `server/packages/core/src/exclusion.test.ts`, `tests/e2e/test_T16_events.py`, `tests/fixtures/metrics/` (add-only)

## Interfaces you provide
```ts
// @gitai/api: src/ingest/metrics.ts
export interface MetricsOutcome { errors: { index: number; error: string }[]; stored: number; batch_id: Uuid }
/** archive=true: live upload; the body is filtered, archived with RawArchive.put, then stored.
 *  archive=false: replay (T15); `batch_id` must be the raw_batches.id of the replayed batch;
 *    the body is already filtered (09 §10 C1), so exclusion is not re-applied and nothing is archived.
 *  `body` is always the bytes as received or as archived; it is never JSON.parsed before the decoder (09 §5.0). */
export function ingestMetricsBody(stores: Stores, p: IngestPrincipal, install_id: string | null, body: Uint8Array,
  archive: boolean, batch_id: Uuid | null): Promise<MetricsOutcome>;   // throws IngestError

// @gitai/api: src/ingest/logs.ts (same archive/batch_id rules; logs are archived as received)
export interface LogsOutcome { accepted: number; dropped: number }
export function ingestLogsBody(stores: Stores, p: IngestPrincipal, install_id: string | null, body: Uint8Array,
  archive: boolean, batch_id: Uuid | null): Promise<LogsOutcome>;     // throws IngestError

export interface IngestPrincipal { principal_id: Uuid; person_id: Uuid | null; is_service: boolean; org_id: Uuid | null /* home org or key org; null only for the bootstrap service key */ }
export class IngestError extends Error { kind: "bad_request" | "internal"; cause?: unknown }   // bad_request carries the client-facing message; internal wraps an AppError

// @gitai/api: src/ingest/session_events.ts (signature fixed here; body owned by T17)
export function write(stores: Stores, p: IngestPrincipal, events: SessionEventInput[]): Promise<void>;   // throws AppError
export interface SessionEventInput { index: number; event_hash: string; event_ts: Date;
  attrs: EventAttrs; values: SessionEventValues; repo_url: string | null; person_id: Uuid | null;
  excluded: boolean }   // true when position 0 is null after exclusion (live match, or an already-filtered replayed batch)

// @gitai/core: src/exclusion.ts
export class ExclusionMatcher { constructor(patterns: string[]); isExcluded(repo_url: string): boolean }
export function currentMatcher(stores: Pick<Stores, "pg">, org: Uuid, now: Date): Promise<ExclusionMatcher>;   // cached 60 s
```
`ingestMetricsBody(.., false, batch_id)` is what T15 replay calls. `IngestPrincipal` is built from T12's `Principal` (`principalId(p)`, the `person_id` of a `user` or `personal` principal, `is_service` = not `kind === "user"`).

## Interfaces you consume
- T12: `allowPending(cliPrincipal)` (T08 resolver; 09 §10 G39 item 1), `requireScope(p, "metrics:write")`, `requireScope(p, "logs:write")`, `principalId`, `decodeAuthorIdentity`.
- T08: `AppError` mapped through `errorShape: "cli"` (CLI error body `{"error": "<message>"}`, 09 §10 C4), `defineRoute`.
- T06 (`@gitai/compat`): `decodeMetricsBatch`, `DecodedEvent { index, event_id, ts, attrs, values, raw, event_hash }`, `EventAttrs`, `EventValues`, `pos`, `normalizeRepoUrl`, `urlKey`, `canonicalJson`; the `gen-metrics-fixtures` binary (Rust, CI-only, in `@gitai/native`).
- T03: `RawArchive.put(tx, org, "metrics" or "logs", principal_id, body)`, `settings.value(.., "prompt_exclusion_patterns", schema)` (09 §10 G36 items 10, 14), `ch.insertRows`, `Clock`.
- T04: the ClickHouse tables listed in Context; Postgres `person_emails`, `repos`, `repo_aliases`, `client_installs`, `raw_batches`.
- T17: `ingest/session_events.write` (stub until T17 merges).

## Steps
1. **Check the ClickHouse DDL from T04** (`server/migrations/clickhouse/0401_init.sql`) against the table in Context. Every table you write must have the listed engine and key and an `event_hash FixedString(64)` column (except `fact_token_usage`). If an `event_hash` column is missing, add it in `1601_event_hash.sql` with `ALTER TABLE … ADD COLUMN IF NOT EXISTS event_hash FixedString(64) DEFAULT ''` (09 §10 A8). You cannot change an engine with ALTER; if an engine is a plain `MergeTree` where the table says `ReplacingMergeTree`, stop and report it (T04 must fix its migration).
2. **Write the tests first** (the list in "Tests to write"), generating fixtures with T06's `gen-metrics-fixtures --out tests/fixtures/metrics/` (never edit them by hand). Run them; they fail because the handlers are stubs.
3. **`exclusion.ts`**: compile each pattern to a `RegExp`: escape every regex metacharacter, then replace the escaped `*` with `.*`; anchor `^…$`; flag `i`. `currentMatcher` caches the compiled matcher per org for 60 s, keyed on the `now` argument (so tests can move the clock). Patterns that fail to compile are skipped with a warning (no pattern text in the log beyond its index).
4. **Route `POST /worker/metrics/upload`** (`defineRoute`, `rawBody: true`, body limit 64 MB: 413 above it, ING-019; `errorShape: "cli"`): resolve principal with `allowPending(cliPrincipal)` (401 `{"error":"unauthenticated"}`; a `pending` principal is held as in the "Onboarding without directory sync" paragraph), `requireScope(p, "metrics:write")` (403 `{"error":"forbidden"}`). `install_id` = `X-Distinct-ID` header. Call `ingestMetricsBody(archive=true, batch_id=null)`. `IngestError` of kind `bad_request` → `400 {"error": msg}`; kind `internal` → `500 {"error":"internal"}`; else `200 {"errors":[{"index":i,"error":msg}, …]}`. Then upsert `client_installs` (step 8).
5. **`ingestMetricsBody`** (in this order; 09 §10 C1):
   1. `decodeMetricsBatch(body)` on the received bytes. It throws `CompatError("InvalidBatch")` for a body that is not JSON, has top-level `v` ≠ 1, or has `events` not an array → `IngestError` `bad_request` (nothing is archived or stored). Per-event decode problems come back in `errors`.
   2. If `archive`: load `currentMatcher`. For every decoded event with `event_id = 5` whose `attrs.repo_url` normalises to a URL the matcher excludes (directly, or through the org-repo lookup in Context), mark its index. If no index is marked, the post-exclusion body is the received bytes unchanged. Otherwise build the post-exclusion body with position `"0"` of the marked events set to `null` and everything else preserved, then `decodeMetricsBatch` that body again (hashes are over the post-exclusion events). How the post-exclusion body is built is TypeScript notes, question 1. If `!archive`, the body is used as given (already filtered) and the first decode is the only one.
   3. Decode errors become response errors **only** when the event is structurally unusable (missing `e` or `t`, `t` not a number). Events with unknown `e` are stored raw with no error. Response indexes are positions in the body that was received.
   4. If `archive`: `batch_id = RawArchive.put(tx, uploader_org, "metrics", p.principal_id, post_exclusion_body)` inside `db.withOrg` (key `raw/{org_id}/metrics/…`); failure → `IngestError` `internal` and stop (no ClickHouse rows). If `!archive`: `batch_id` = the argument (`bad_request` if `null`).
   5. For each decoded event take `event_hash` from the decoder, `event_ts = ts`, `repo_url` (attr 1), `repo_id`, `person_id`.
   6. Build row arrays and insert per table with `ch.insertRows` (one INSERT per table per request, `async_insert=1, wait_for_async_insert=1`). Any insert error → `IngestError` `internal` (the whole batch is retried; dedupe makes that safe).
   7. Hand SessionEvent (e=5) inputs to `session_events.write` with `excluded = (position 0 is null or absent)`; an error → `IngestError` `internal`.
   8. Return `MetricsOutcome { errors, stored, batch_id }`. Assert every `errors[].index < events.length` of the received envelope before returning (the response index space is the received events array; take the count from the decoder's result: decoded events plus errors).
6. **Row mapping**: write exactly the columns of T04's DDL; `received_at = clock.now()`, `org_id` = the event's org (09 §10 G39 item 7: `Committed`, `RewriteCommitted` and `Checkpoint` events go to the resolved repo's org when the repo is known; every other event, including `SessionEvent` and token-usage events, goes to the uploader's home org or the key's org; ORG-004), `person_id`, `git_ai_version` = attr 0, `repo_id` only where the table has that column.
   - `gitai_events_raw`: one row per event: `event_ts, event_id, event_hash, batch_id, event_index = index, install_id (or ''), person_id, repo_url (or ''), attrs = canonicalJson(raw.a), values = canonicalJson(raw.v)`, except for e=5 where `values` has position `"0"` set to `null` (copy `raw.v`, set `"0"` to `null`, then canonicalise).
   - `fact_committed` (e=1): one row **per entry of `tool_model_pairs`**, index `i`; all rows of one event share its `event_hash`:
     - `i = 0` (`"all"`): `tool='all'`, `model=''`, `human_additions=v0`, `git_diff_added_lines=v2`, `git_diff_deleted_lines=v1`, `ai_additions=v5[0]`, `ai_accepted=v6[0]`.
     - `i ≥ 1`: split `"tool::model"` at the first `::`; `human_additions=0`, `git_diff_added_lines=0`, `git_diff_deleted_lines=0`, `ai_additions=v5[i]`, `ai_accepted=v6[i]`.
     - On every row: `author` (attr 2 as sent), `repo_url`, `repo_id`, `commit_sha` (attr 3), `base_commit_sha` (attr 4), `branch` (attr 5), `first_checkpoint_ts` (pos 10), `commit_subject` (pos 11), `author_ts` (pos 15), `commit_ts` (pos 16), `patch_id` (pos 17), `commit_source` (pos 18).
     - Do **not** store `commit_body` (pos 12), `authorship_note` (pos 13) or `hunks` (pos 14) in `fact_committed`; they remain in `gitai_events_raw`. (The note itself arrives through T14.)
     - Arrays of different lengths: use the shortest length and log a warning with the counts only.
   - `fact_rewrite_committed` (e=7): the same split as Committed into T04's columns, plus `operation_kind` (pos 15) and `original_commit_shas` (pos 16, `Array(String)`).
   - `fact_checkpoint` (e=4): one row per event: `checkpoint_ts=v0, kind=v1, file_path=v2, lines_added=v3, lines_deleted=v4, lines_added_sloc=v5, lines_deleted_sloc=v6, external_tool_use_id=v7, edit_kind=v8, checkpoint_type=v9`, attrs `author, repo_url, branch, base_commit_sha, session_id, external_session_id, trace_id, tool, model`.
   - `fact_agent_usage` (e=2): `event_ts, event_hash, person_id, session_id, external_session_id, tool, model, repo_url, branch`.
   - `fact_token_usage` (e=9): one row with positions mapped to T04's columns as listed in Context (`bucket_ts` as `DateTime`, `speed` as `UInt8`, unset numbers → 0), attrs `session_id, model, tool, external_session_id, parent_session_id, repo_url, pricing_catalog`, plus `person_id`, `repo_id`. Missing `session_id` or `bucket_ts` → per-event error `"token usage without session_id or bucket_ts"` (the raw row is still stored).
   - e=3, 6, 8 and unknown: `gitai_events_raw` only.
7. **Route `POST /worker/logs/upload`** (`rawBody: true`): same auth; scope `logs:write`. Body (05 §4): `{"version":1,"git_ai_version"?,"daemon_id"?,"install_id"?,"events":[{"id"?,"kind":"log" or "heartbeat","timestamp":"<RFC3339>","level":"trace" or "debug" or "info" or "warn" or "error","target"?,"message":"","fields"?:{…},"repo_url"?,"git_ai_version"?}]}`. `ingestLogsBody`: parse (logs carry no u64 identifiers, so `JSON.parse` of the bytes is allowed here; not JSON or no `events` array → `bad_request`); if `archive`, `RawArchive.put(tx, uploader_org, "logs", …)` with the body as received, failure → `internal`. Insert into `cli_logs(org_id` = the uploader's home org or the key's org`, received_at, event_ts = timestamp, install_id = body install_id or header, daemon_id, git_ai_version = event value or body value, repo_url, level, kind, target, message, fields = JSON string, event_hash = SHA-256 hex of canonicalJson(event))`. Events with invalid `kind`, `level` or `timestamp` are dropped and counted in `dropped`. Heartbeats update `client_installs.os` from `fields.os`, `last_seen_at`, `git_ai_version`. Respond `200 {"accepted": n, "dropped": d, "enqueued": true}` (all three fields required by the client).
8. **Client installs (ING-015)**: after a successful metrics or logs upload, when `X-Distinct-ID` is present, upsert `client_installs(org_id, install_id, person_id, git_ai_version, last_seen_at = now, last_metrics_at = now)` (logs: `last_seen_at` only). `git_ai_version` comes from `User-Agent: git-ai/<version>`; if that header is absent or differently formed, use attr 0 of the first event. Errors here are logged and ignored (never fail the upload).
9. **Tolerant transport (ING-018)**: requests that carry both `X-API-Key` and `Authorization` are resolved by T12's order (key first); a percent-encoded `X-Author-Identity` header is accepted (decode it with `decodeAuthorIdentity` if you read it; never reject a request because of it).
10. Never treat per-event field problems as batch errors; never return 4xx for an empty `events` array (`200 {"errors":[]}`).
11. Run the tests and the Definition of done commands; fix until they pass.

## Rules and edge cases
- Every ClickHouse timestamp column is `DateTime64(3, 'UTC')` (09 §3.4; T04). Row objects carry timestamps formatted with millisecond precision as UTC (`YYYY-MM-DD HH:MM:SS.mmm`, produced by one shared formatter used by every insert in this task); never second-resolution `DateTime` for a `DateTime64(3)` column. `UInt64` and `Int64` values stay decimal strings from the decoder to the insert (09 §5.0); never convert them with `Number(...)`.
- The response `errors[].index` must always be `< events.length`; assert this before responding.
- Never log raw values (they can contain commit subjects, file paths and transcript text). Log counts per event id only (`log.info({ org_id, request_id, counts }, "metrics ingest")`).
- Timestamps: `t` is unix seconds; store as `DateTime('UTC')`. Reject (per-event error) only if `t` is missing or not a number; out-of-range future times (> now + 1 day, with `now` from `stores.clock.now()`) are stored with a warning.
- The same batch posted twice (or split differently) must not double any fact (test `idempotent_resend`).
- Exclusion changes take effect for new uploads within 60 s; stored rows are not rewritten, and replay does not re-apply the current list (09 §10 C1).
- Throughput target: 1000-event batch processed in < 300 ms on the dev stack (benchmark test, `it.skip("benchmark: ...")`).
- Nothing synchronous over about 10 ms runs on the event loop (09 §10.8 TS8): the decode is awaited (threadpool), row building for a 1000-event batch is plain loops.

## Tests to write
Fixtures: generate with T06's `gen-metrics-fixtures` into `tests/fixtures/metrics/`: `committed_two_tools.json`, `committed_human_only.json`, `checkpoint_batch.json`, `token_usage_corrections.json`, `session_events_claude.json`, `mixed_all_ids.json` (one event of each id 1–9), `unknown_event_id.json`, `batch_1000.json`. Test case names and requirement IDs are unchanged from the Rust-era file.

Unit tests (`server/packages/core/src/exclusion.test.ts`; `pnpm --filter @gitai/core test`):
1. `exclusion_glob`: patterns `["https://github.com/acme/secret-*"]` → `https://github.com/Acme/Secret-Payments` excluded; `https://github.com/acme/alpha` not excluded; `*/secret-*` matches `https://github.com/acme/secret-x`.
2. `exclusion_cache_refresh`: change the setting; with `now` + 30 s the old list is used, with `now` + 61 s the new list is used. (This one needs Postgres: put it in `server/packages/core/test/t16_exclusion.int.test.ts` and keep test 1 as the unit test.)

Integration tests (`server/packages/api/test/t16_metrics.int.test.ts`; `pnpm --filter @gitai/api exec vitest run test/t16_metrics.int.test.ts`):
3. `response_shape_empty`: `{"v":1,"events":[]}` → `200 {"errors":[]}`.
4. `batch_of_1000_accepted`: `batch_1000.json` → 200 in one request; `gitai_events_raw FINAL` has 1000 rows for its `batch_id`.
5. `all_ids_routed`: `mixed_all_ids.json` → `gitai_events_raw` 9 rows; one row each in `fact_committed` (per pair), `fact_agent_usage`, `fact_checkpoint`, `fact_rewrite_committed`, `fact_token_usage`; e=5 handed to `session_events.write`; e=3, 6, 8 raw only.
6. `committed_rows`: `committed_two_tools.json` (pairs `["all","claude::opus","cursor::gpt"]`, ai_additions `[30,20,10]`) → `fact_committed FINAL` has 3 rows for the SHA: `all`/`''` with `human_additions` and 30; `claude`/`opus` 20; `cursor`/`gpt` 10.
7. `committed_human_only`: `tool_model_pairs = ["all"]` → one row with `tool='all'` and `ai_additions = 0`.
8. `checkpoint_rows`: 5 checkpoint events → 5 `fact_checkpoint` rows with the right `kind` and `lines_added`; one with `kind='ai_agent'`, `lines_added=12` carries the event's `session_id`.
9. `rewrite_dispatch`: an e=7 fixture with `15: "rebase"` → `fact_rewrite_committed.operation_kind = 'rebase'` and `original_commit_shas` populated (not read as `author_ts`).
10. `idempotent_resend`: post `mixed_all_ids.json` twice, then once more split into two batches → `SELECT count() FROM gitai_events_raw FINAL` equals the number of events; same for every fact table.
11. `token_usage_highest_seq`: emissions for one key with `emitted_seq` 5 (`total_tokens` 100) then 7 (`total_tokens` 80) → one row with 80; three emissions with seq 1, 3, 2 and totals 100, 50, 999 → one row with 50.
12. `token_usage_speed_is_key`: same bucket, speed 0 and 1 → two rows.
13. `unknown_event_id_stored_raw`: e=42 → raw row, no error, no fact rows.
14. `unknown_position_and_wrong_type`: an event with position `"99"` and a string at a numeric position → 200, no error, row stored with that value unset.
15. `bad_event_index_error`: event missing `t` at index 2 → `errors: [{"index":2,…}]`, other events stored.
16. `malformed_body_400`: `not json` → 400 `{"error": …}` and no new `raw_batches` row; `{"v":2,"events":[]}` → 400.
16b. `body_limit_64mb` (ING-019): a 60 MB batch → 200; a 65 MB body → 413 with a JSON `error` and no `raw_batches` row.
16c. `exclusion_via_alias` (ING-011 AC3, AC4): pattern `*/acme/secret*`; `repo_aliases` maps `https://github.com/alice/secret` to repo `acme/secret`; a SessionEvent with the fork URL → `excluded = true` and position 0 null in the archived batch; a SessionEvent with no `repo_url` → kept.
17. `auth`: no credentials → 401 and no `raw_batches` row; personal key without `metrics:write` → 403; the built-in worker service key (scopes `notes:read`, `notes:write`, `notes:reconcile` only, 09 §10 B2) → 403; a service key created with `metrics:write` → 200.
18. `both_headers_and_author_identity`: request with both `X-API-Key` (service) and `Authorization: Bearer <user>`, plus `X-Author-Identity: Ada%20Lovelace%20%3Cada%40x.test%3E` → 200.
19. `person_from_user_principal`: alice's bearer → rows carry her `person_id`.
20. `person_from_author_for_service`: service key, attr 2 `Ada <ADA@x.test>` with `person_emails('ada@x.test')` linked → rows have that `person_id`; unknown author → `person_emails` row with `person_id NULL, source 'git'`.
21. `repo_resolution`: `repos.url_key = https://github.com/acme/alpha`, event `repo_url = https://github.com/Acme/Alpha` → `repo_id` set; a URL in `repo_aliases` → that alias's `repo_id`; unknown URL → `repo_id` NULL, `repo_url` kept.
22. `raw_archive_first`: Blob failure (inject a failing `BlobStore`) → 500, no ClickHouse rows.
23. `archive_row_on_200`: after a 200, the blob and a `raw_batches` row (`kind='metrics'`, `blob_key`, `size_bytes`, `principal_id`, `received_at`) exist.
24. `exclusion_before_archive`: pattern matching the repo of a SessionEvent containing marker text `SECRET-MARKER-16` → the archived blob (gunzipped) contains no `SECRET-MARKER-16`; the input handed to `session_events.write` has `excluded = true`; `gitai_events_raw.values` for that event has no marker.
25. `replay_mode`: `ingestMetricsBody(archive=false, id)` on an archived body → no new `raw_batches` row, rows carry `batch_id = id`, and `event_hash` values equal those of the live upload.
26. `raw_session_event_has_no_text`: a non-excluded SessionEvent → `gitai_events_raw.values` has position `"0"` = null.
27. `client_install_upsert`: `X-Distinct-ID: D`, `User-Agent: git-ai/1.7.6`, alice's bearer → `client_installs(D)` has version `1.7.6`, `person_id` = alice and a fresh `last_metrics_at`.
28. `logs_upload`: 3 events (1 heartbeat with `fields.os="macos"`, 1 log, 1 invalid level) → `{"accepted":2,"dropped":1,"enqueued":true}`; `cli_logs` has 2 rows; `client_installs.os='macos'`.
29. `logs_idempotent_resend` (CMP-014): post the same logs batch twice, `OPTIMIZE TABLE cli_logs FINAL` → `cli_logs` row count unchanged.
30. `session_events_handed_over`: with a test double for `session_events.write` (`vi.mock`), e=5 events are passed with correct `index` values.
E2E (`tests/e2e/test_T16_events.py`, unchanged Python):
31. `test_commit_produces_fact_committed` (06 M3 acceptance): `fake_agent` writes 12 lines, dev commits; wait for metrics; `fact_committed` row with `tool != 'all'` has `ai_additions` equal to `git-ai stats --json` → `ai_additions` for that commit, and `ai_accepted` likewise.
32. `test_checkpoints_arrive`: same scenario → at least one `fact_checkpoint` row with `kind='ai_agent'` for the session.

33. `u64_values_stay_exact` (TS5, 09 §5.0; added in this edition, integration, `t16_metrics.int.test.ts`): a `token_usage` event with `input_tokens` = `18446744073709551615` (sent as a JSON number literal in the body bytes) is stored in `fact_token_usage` as exactly that value, and its `event_hash` equals the one in the decoded fixture JSON.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass (test 29 and the benchmark may stay skipped with the stated reason).
- [ ] `task test:unit` exits 0 (includes the `exclusion` unit test).
- [ ] `task test:integration` exits 0 (includes `t16_metrics`); for a quicker loop: `task stack:stores` then `pnpm --filter @gitai/api exec vitest run test/t16_metrics.int.test.ts`.
- [ ] `task test:e2e -- -k T16` exits 0.
- [ ] After the e2e run, `clickhouse-client -q "SELECT event_id, count() FROM gitai.gitai_events_raw FINAL GROUP BY 1"` shows ids 1, 2, 4 (and 9 if the agent reported tokens).
- [ ] `grep -rnE "log\.(info|debug|warn|error|trace)\(.*(values|raw_json|body)" server/packages/api/src/ingest server/packages/api/src/routes/metrics.ts` prints nothing.
- [ ] `grep -rn "JSON.parse" server/packages/api/src/ingest/metrics.ts` prints nothing (metrics bytes go to the decoder, 09 §5.0).
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`, no non-null assertions, no `any`, no unchecked casts outside tests).
- [ ] Hand-off notes filled in; the PR description lists the Implements IDs, and its Evidence block is the real, unedited output of the Definition-of-done commands above, run on a committed tree (never retyped or summarised).

## Out of scope
Transcript row storage and the read API (T17), the replay endpoint (T15), OTel (T18), `fact_landed_attribution` (T24), the admin screen for the exclusion list (T40), retention deletes (T41), path normalisation of a doubled leading slash (T08).

## Hand-off notes
- `fact_committed` has one `tool='all'`, `model=''` row per commit carrying commit totals; per-tool rows carry only AI counts. T35 must sum per-tool rows for tool breakdowns and use the `all` row for totals (M06).
- T17 owns `ingest/session_events.ts`; the signature above is fixed, including `excluded`.
- `exclusion` moved here from T17 because 09 §10 C1 requires exclusion before archiving, which happens in this task. T17 and T40 consume it.
- For T15: `ingestMetricsBody` and `ingestLogsBody` take a trailing `batch_id: Uuid | null`; pass the `raw_batches.id` with `archive=false`. Replay does not re-apply exclusion (the archived body is already filtered).
- `gitai_events_raw` stores SessionEvent rows with position `"0"` = null, so transcript text exists only in `fact_session_events` (owner-only access, transcript retention).
- T31 uses `client_installs.last_metrics_at`, `last_seen_at`, `os`, `git_ai_version`.
- Open question: exclusion pattern syntax is not specified (SPECS §6.4); this task implements the glob rule in Context.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
1. **Building the post-exclusion body without parsing it in JavaScript.** The Rust build re-serialised the whole envelope after nulling position `"0"`. 09 §5.0 and §5.4 forbid `JSON.parse` of a metrics body (u64 values lose precision), and `@gitai/compat` has no function that redacts a batch. Why it matters: the archived body and every `event_hash` must be exact (C1, ING-010). Suggested default: ask the T06 owner for a 09 §10 amendment adding `redactSessionEvents(body: Uint8Array, indices: number[]): Promise<Uint8Array>` to `@gitai/compat` and `@gitai/native` (Rust, sets `v["0"]` to `null` for the listed event indices and leaves every other byte value semantically unchanged). Until it exists, the interim fallback is: when at least one event is excluded, `JSON.parse` the received body, null the positions, `JSON.stringify` it, and accept that integers above 2^53 in that one batch are not exact; record this in the hand-off and keep test 33 on the no-exclusion path. This is a contract change, so it is an "ask first" item (AGENTS.md §7).
2. **`DecodedEvent.raw` precision.** `gitai_events_raw.attrs` and `.values` are written from `canonicalJson(raw.a)` and `canonicalJson(raw.v)`. If `raw` is a JS value built from `JSON.parse`, integers above 2^53 in it are not exact. Suggested default: T06 returns such integers inside `raw` as decimal strings (the same rule as `values`); if it does not, report it as a T06 gap. 09 §5.4 does not say.
3. **`decodeMetricsBatch` and `v != 1`.** 09 §5.4 says it throws `InvalidBatch` "only for a structurally broken envelope". Test 16 needs `{"v":2,"events":[]}` to give 400. Suggested default: T06's decoder treats `v != 1` as structurally broken; if it does not, this task rejects `v != 1` after decoding, using the version the decoder exposes, and reports the gap.
4. **Registration line for the core namespace.** 09 §5.0 says `exclusion` is a namespace export of `@gitai/core` like `settings` and `audit`; this task adds the one export line to `core/src/index.ts` (09 §10 A4).
- **Audit 2026-12-02: ACCEPTED LIMIT (09 §5.4).** An integer above 2^53 inside JSON that reaches TypeScript through a JavaScript parse (transcript `raw_json`, CAS `content`, `DecodedEvent.raw`) may lose precision; the raw bytes are always archived unchanged, hashes of metrics events come from the original bytes, and a test expects a clean outcome (never a crash) for such input.

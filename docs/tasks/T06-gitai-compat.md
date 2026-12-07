# T06 — `@gitai/native` and `@gitai/compat`: note parsing, metrics decoding, git-ai runner, fixtures

> Incorporates 09 §10 amendments: A1, F4, G54, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M0 |
| Wave | 1 |
| Size | L |
| Depends on | T01 |
| Blocks | T07, T14, T16, T24 |
| Implements | CMP-007 (partly: the compat layer side; the worker image is T02), NOT-012 (partly: `parseNote`; storage is T14), ING-001 (partly: decoding), ING-003 (partly: which events are per-event errors), ING-008 (partly: dispatch by event id), ING-010 (partly: `event_hash`), ING-017 (partly: `normalizeRepoUrl`, `urlKey`), ATT-015 (partly: ignore patterns), CMP-011 (partly: `gen-metrics-fixtures --out` and `FIXTURES_DIR`), REC-007 (partly: `GitAiRunner`), OTL-017 (partly: `claudeSessionKey`) |
| Branch | `task/T06-gitai-compat` |

**Goal:** A thin compatibility layer over the pinned upstream `git-ai` crate that parses notes, decodes metrics batches, computes event hashes, normalizes repo URLs, exposes git-ai's ignore patterns, derives Claude session keys and runs the pinned `git-ai` binary, plus golden fixtures produced by upstream's own encoder. In this edition it is two packages: `@gitai/native` (the only Rust in the repo: a napi-rs addon that calls the upstream crate) and `@gitai/compat` (the TypeScript facade every other package imports, plus `GitAiRunner`).

**Done when:** every box in "Definition of done" is ticked; in short: `task native:build` exits 0, `pnpm --filter @gitai/compat test` and `cd server/packages/native && cargo test --no-default-features` exit 0, `cd server/packages/native && cargo run --release --no-default-features --bin gen-metrics-fixtures -- --out /tmp/fx && diff -r /tmp/fx ../../../tests/fixtures/metrics` prints nothing except `README.md` being only in the repo, and `FIXTURES_DIR=/tmp/fx pnpm --filter @gitai/compat test -- -t decode` exits 0.

## Goal
A thin layer over the pinned upstream `git-ai` crate that gives the server everything it needs to stay wire-compatible without re-implementing the CLI (D1, D7, D16, 09 §10.8 TS2): parse authorship notes into sessions and line ranges, decode the positional metrics batch format into typed events with per-event errors, compute the event dedupe hash, normalize repo URLs exactly like the CLI, derive Claude session keys, expose git-ai's default ignore patterns, and run the pinned `git-ai` binary as a subprocess with timeouts. It also produces golden metrics fixtures (and their expected decoded form) from upstream's own encoder so every decoder test uses real wire data, and the generator and decoder tests can be pointed at another directory so the weekly drift job (T44) can rerun them with upstream HEAD (09 §10 F4).

**No git-ai parsing, decoding or rewrite logic is ever written in TypeScript.** The Rust glue in `@gitai/native` calls upstream functions and converts results; `@gitai/compat` reshapes and types them.

## What already exists and what changes
This task was built once in Rust (crate `gitai-compat`). The language-neutral outputs are **seeded** in the repository and are not rewritten by hand:
- `tests/fixtures/notes/*.txt` (5 files: `human_only`, `ai_session`, `mixed_human`, `legacy_prompts`, `invalid`): exist, unchanged. Add-only for later tasks.
- `tests/fixtures/metrics/*.json` (8 files) and `tests/fixtures/metrics/README.md`: exist, produced by the Rust-era generator with a fixed key order and fixed timestamps. The new generator must reproduce these 8 files **byte for byte**; the existing `README.md` must be updated by hand (new regenerate command, mention of `.decoded.json`).
- What is new: (1) the generator moves to `server/packages/native` and additionally writes `<name>.decoded.json` next to each of the 8 files (8 new files; none exist yet); (2) the decoder tests become vitest tests in `@gitai/compat` reading both files; (3) the napi-rs addon, the TypeScript facade and the TypeScript `GitAiRunner` are new code.
- Everything the Rust crate did (note rules, decode rules, canonical JSON, URL normalization, ignore patterns, session key, runner semantics) stays; it is the behavioural spec for the glue.

## Read first
- SPECS.md §9 (CMP-007, CMP-011, CMP-013), §5 (NOT-012), §6 (ING-001, ING-003, ING-008, ING-010, ING-017), §11 (ATT-015), §12 (REC-007), §8 (OTL-017).
- `docs/09-build-contracts.md` §1 (toolchain), §5.0 (Rust-to-TypeScript mapping, integers), §5.4 (interface: the contract; implement exactly, with the additions below), §8.1 and §8.4 (tests, fixtures), §9, §10 A1, F4, G54, §10.8 TS1 to TS9.
- `docs/05-client-api-contract.md` §0 F2, F5, F7; §3 (all of it: envelope, attributes, event ids, position tables, responses).
- `docs/reference/git_ai_standard_v3.0.0.md` §1 (attestation section and metadata; key prefixes `s_`, `h_`, legacy hashes).
- `docs/04-data-model.md` §1.2 (`note_sessions`, `note_ranges`).

## Context
### Upstream code you call from Rust (pinned commit `cb36be43183841dfb378921eeb167469732667ce`; paths relative to the upstream repo root)
Upstream is Rust and a library too (`src/lib.rs` makes `metrics`, `authorship`, `repo_url` public). `src/metrics/types.rs:1-2` says its types are "exported for use by external crates (e.g., ingestion server)". The addon uses them; it does not copy them. These are upstream paths and are correct as written.

| Need | Upstream item | Location |
|---|---|---|
| Batch and event envelope | `git_ai::metrics::{MetricsBatch, MetricEvent}` (`v`, `events[]` with `t`, `e`, `v`, `a`) | `src/metrics/types.rs:45-55`, `:117-121` |
| Sparse map type | `git_ai::metrics::types::SparseArray = HashMap<String, Value>` | `src/metrics/types.rs:13` |
| Event ids | `git_ai::metrics::types::MetricEventId` (1..9) | `src/metrics/types.rs:17-28` |
| Decoding positions | trait `git_ai::metrics::PosEncoded::from_sparse(&SparseArray) -> Self` (wrong-typed values become "not set", exactly the client's behaviour) | `src/metrics/pos_encoded.rs:18-23`, getters `:62-200` |
| Value structs | `git_ai::metrics::{CommittedValues, AgentUsageValues, InstallHooksValues, CheckpointValues, SessionEventValues, OtelTraceValues, RewriteCommittedValues, TokenUsageValues}`, `git_ai::metrics::events::DaemonIngestAnomalyValues` | `src/metrics/mod.rs:18-21`; `src/metrics/events.rs:69` (Committed), `:409` (RewriteCommitted), `:669` (AgentUsage), `:721` (InstallHooks), `:835` (Checkpoint), `:1091` (DaemonIngestAnomaly), `:1917` (SessionEvent), `:2053` (OtelTrace), `:2456` (TokenUsage) |
| Attributes | `git_ai::metrics::EventAttributes` + `PosEncoded::from_sparse` | `src/metrics/attrs.rs:48-71`, `:347` |
| Field type | `PosField<T> = Option<Option<T>>`: `None` = not set, `Some(None)` = explicit null, `Some(Some(v))` = value | `src/metrics/pos_encoded.rs:16` |
| Note parsing | `git_ai::authorship::authorship_log_serialization::AuthorshipLog::deserialize_from_string(&str)` → `attestations: Vec<FileAttestation { file_path, entries: Vec<AttestationEntry { hash, line_ranges }> }>`, `metadata: AuthorshipMetadata { schema_version, git_ai_version, base_commit_sha, prompts, humans, sessions }` | `src/authorship/authorship_log_serialization.rs:25-36`, `:60-108`, `:125-128`, `:198-221` |
| Line ranges | `git_ai::authorship::authorship_log::LineRange { Single(u32), Range(u32, u32) }` (inclusive) | `src/authorship/authorship_log.rs:14-17` |
| Session / prompt records | `SessionRecord { agent_id: AgentId { tool, id, model }, human_author, custom_attributes }`, `PromptRecord { agent_id, human_author, … }` | `src/authorship/authorship_log.rs:198-222`; `src/authorship/working_log.rs:42-46` |
| Session id derivation | `git_ai::authorship::authorship_log_serialization::generate_session_id(agent_id, tool)` = `"s_" + sha256("{tool}:{agent_id}")[0..14]` | `:492-500` |
| Repo URL normalization | `git_ai::repo_url::normalize_repo_url(&str) -> Result<String, String>` | `src/repo_url.rs:6-79` |
| Ignore patterns | `git_ai::authorship::ignore::{default_ignore_patterns, build_ignore_matcher, IgnoreMatcher::is_ignored}` | `src/authorship/ignore.rs:48-98` |

All of these were public at the pinned commit when the task was built in Rust (nothing needed vendoring). If one proves unreachable in the addon build, copy the minimum code into `server/packages/native/src/vendored/` with an Apache-2.0 header naming the upstream file and commit, and report it in hand-off notes (09 §5.4).

### Attestation keys (Git AI Standard v3)
- `s_<14hex>::t_<14hex>` → AI session; the **session key** is the part before `::`; look it up in `metadata.sessions`.
- `h_<14hex>` → known human (IDE extension). Human, not AI.
- Any other key (16 hex, or 7 chars for very old notes) → legacy AI prompt; the session key is the whole hash; look it up in `metadata.prompts`.
- Lines with no attestation are treated as **human** by this product (04 §1.2; 07 §1.2). A note with no AI attestations is a human-only commit (git-ai writes such notes for every commit it sees, D38).

### Metrics wire rules (05 §3)
- Envelope `{"v":1,"events":[{"t":u32,"e":u16,"v":{…},"a":{…}}]}`. Unknown positions are ignored; wrong-typed values are "not set". Unknown event ids must not fail the batch (forward compatibility).
- Per-event errors are reported in the 200 response as `{"errors":[{"index":i,"error":"…"}]}`; listed events are never retried by the client. So report an event as an error only when it is **structurally** broken (not an object, `t`/`e` missing or wrong type or out of range, `v`/`a` not objects). Everything else decodes (ING-003).
- The client retries whole batches on any non-200, re-sending identical events: dedupe is by `event_hash` (defined in T04): lowercase hex sha256 of `"{e}|{t}|{canonical(v)}|{canonical(a)}"`, where `canonical` serializes JSON with object keys sorted recursively and no whitespace.
- **JS number precision (09 §5.0).** A metrics body is never `JSON.parse`d in JavaScript. The body crosses the boundary as bytes and is parsed in Rust, so a `u64` above 2^53 (token counts, microdollars, unix times) is never rounded.

### Drift support (09 §10 F4)
T44's weekly job runs `gen-metrics-fixtures --out <dir>` (built from upstream HEAD) and then `FIXTURES_DIR=<dir> pnpm --filter @gitai/compat test -- -t decode`. So: the generator takes `--out <dir>` and writes **every** file the decoder tests read (the 8 batch files, their 8 `.decoded.json` goldens, and the hand-written `bad_events.json` written verbatim from a string constant); and every test whose name starts with `decode` reads its fixtures from `$FIXTURES_DIR` when that variable is set, else from `tests/fixtures/metrics/` at the repo root.

## You own
- `server/packages/native/**` (Rust addon crate `gitai-native`, npm package `@gitai/native`, the `gen-metrics-fixtures` binary)
- `server/packages/compat/**` (npm package `@gitai/compat`; replaces T01's skeleton)
- `tests/fixtures/metrics/**` (the 8 seeded batch files, the 8 new `.decoded.json` goldens, and `README.md`)
- `tests/fixtures/notes/**` (hand-written note fixtures, seeded; not listed in the original 09 §2 but recorded in 09 §10 G5). Add-only for later tasks (for example T14's `ai_two_sessions.txt`).
- Registration-line exception only (09 §10 A4): the `native:build` and `native:test` Taskfile targets and the Rust toolchain/workspace lines, if T01 did not already add them (see "TypeScript notes and open questions").

## Interfaces you provide
Exactly 09 §5.4 (the exported TypeScript interface there is the contract), with these elaborations. All are the same contract; 09 §10 G54 records the as-built additions (`base_commit_sha`, `raw`, `event_hash`, `canonicalJson`, `pos`, `isIgnored`, `version`, `IgnoreMatcher`, `ignoreMatcher`).

### `@gitai/compat` (what the rest of the server imports; TypeScript)
```ts
export class CompatError extends Error { code: "InvalidNote" | "InvalidBatch" | "Io" }

// ---- notes ----
export interface ParsedNote { schema_version: string; base_commit_sha: string; sessions: NoteSession[]; ranges: NoteRange[]; human_only: boolean }
export interface NoteSession { session_key: string; agent: string | null; model: string | null; external_session_id: string | null; human_author: string | null }
export interface NoteRange { file_path: string; session_key: string; start_line: number; end_line: number }
export function parseNote(content: string): ParsedNote;                       // throws CompatError("InvalidNote")

// ---- metrics ----
export interface DecodedBatch { events: DecodedEvent[]; errors: { index: number; error: string }[] }
export interface DecodedEvent { index: number; event_id: number; ts: Date; attrs: EventAttrs; values: EventValues;
                                raw: JsonValue; event_hash: string }
export type EventAttrs = Record<string, JsonValue | undefined>;
export type EventValues = /* the discriminated union in 09 §5.4: kind committed, agent_usage, install_hooks, checkpoint,
                             session_event, otel_trace, rewrite_committed, daemon_ingest_anomaly, token_usage, unknown */;
export function decodeMetricsBatch(body: Uint8Array): Promise<DecodedBatch>;   // throws CompatError("InvalidBatch") only for a structurally broken envelope
export function eventHash(e: number, t: number, v: JsonValue, a: JsonValue): string;
export function canonicalJson(v: JsonValue): string;
export function pos<T>(f: T | null | undefined): T | null;                    // x ?? null: flattens not-set and null

// ---- misc ----
export function normalizeRepoUrl(raw: string): string | null;
export function urlKey(normalized: string): string;                            // lowercase
export function defaultIgnorePatterns(): string[];
export function isIgnored(path: string, patterns: string[]): boolean;          // = ignoreMatcher(patterns).isIgnored(path)
export interface IgnoreMatcher { isIgnored(path: string): boolean }
export function ignoreMatcher(patterns: string[]): IgnoreMatcher;              // G54: build once, check many paths
export function claudeSessionKey(external_uuid: string): string;               // generateSessionId(uuid, "claude")

// ---- runner (pure TypeScript, no addon) ----
export interface RunSpec { cwd: string; home: string; env: [string, string][]; args: string[]; timeout_ms: number }
export interface RunOutput { status: number; stdout: string; stderr: string; timed_out: boolean }
export class GitAiRunner { constructor(opts: { bin: string });
  run(spec: RunSpec): Promise<RunOutput>; version(): Promise<string> }
```
Notes on the types:
- `ts` is `new Date(t * 1000)`. `raw` is the original event object. `event_hash` is computed in Rust from the original bytes of `v` and `a` (never from re-encoded structs).
- Integers: `u32`/`u16`/`f64` fields are JavaScript numbers. **Every `u64` or `i64` field is a decimal string** (for example `first_checkpoint_ts`, `author_ts`, `commit_ts`, `checkpoint_ts`, `bucket_ts`, every token count, `est_cost_micro_usd`, `transcript_cost_micro_usd`, `emitted_seq`, the `DaemonIngestAnomaly` counters). Callers that know a value is small use `toSafeInt` from `@gitai/core` (09 §5.0). Which positions are `u64` is read from upstream's field types, not guessed; 05 §3.4 shows the same split.
- Positional fields keep upstream's three states: property **absent** = not set, `null` = explicit null, value = value. JSON `undefined` never appears in the goldens (absent keys are omitted).
- `values` and `attrs` use **property names equal to upstream's public field names**, which are the `Name` columns of 05 §3.2 and §3.4. They are listed in the next subsection.

### Property names per event id (from 05 §3; mark of verification below)
`attrs` (`EventAttributes`, 05 §3.2): `git_ai_version`, `repo_url`, `author`, `commit_sha`, `base_commit_sha`, `branch`, `tool`, `model`, `prompt_id`, `external_session_id`, `session_id`, `trace_id`, `parent_session_id`, `external_parent_session_id`, `custom_attributes`, `pricing_catalog`.

| e | `kind` | `values` property names (positions in 05 §3.4) |
|---|---|---|
| 1 | `committed` | `human_additions` (0), `git_diff_deleted_lines` (1), `git_diff_added_lines` (2), `tool_model_pairs` (3), `ai_additions` (5), `ai_accepted` (6), `first_checkpoint_ts` (10), `commit_subject` (11), `commit_body` (12), `authorship_note` (13), `hunks` (14), `author_ts` (15), `commit_ts` (16), `patch_id` (17), `commit_source` (18) |
| 2 | `agent_usage` | none (values are `{}`) |
| 3 | `install_hooks` | `tool_id` (0), `status` (1), `message` (2) |
| 4 | `checkpoint` | `checkpoint_ts` (0), `kind` (1), `file_path` (2), `lines_added` (3), `lines_deleted` (4), `lines_added_sloc` (5), `lines_deleted_sloc` (6), `external_tool_use_id` (7), `edit_kind` (8), `checkpoint_type` (9), `attribution_recovery_metadata` (10) |
| 5 | `session_event` | `raw_json` (0), `external_event_id` (1), `external_parent_event_id` (2), `external_tool_use_id` (3) |
| 6 | `otel_trace` | same four as e=5 |
| 7 | `rewrite_committed` | `human_additions` (0), `git_diff_deleted_lines` (1), `git_diff_added_lines` (2), `tool_model_pairs` (3), `ai_additions` (5), `ai_accepted` (6), `commit_subject` (11), `commit_body` (12), `authorship_note` (13), `hunks` (14), `operation_kind` (15), `original_commit_shas` (16) |
| 8 | `daemon_ingest_anomaly` | `trace_payloads_dropped_queue_full` (0), `trace_connections_dropped` (1), `telemetry_metric_batches_dropped` (2), `checkpoints_dropped` (3) |
| 9 | `token_usage` | `bucket_ts` (0), `input_tokens` (1), `output_tokens` (2), `cache_read_tokens` (3), `cache_write_tokens` (4), `total_tokens` (5), `reasoning_output_tokens` (6), `est_cost_micro_usd` (7), `credits` (8), `message_count` (9), `emitted_seq` (10), `speed` (11), `speed_inferred` (12), `cache_write_1h_tokens` (13), `long_context_input_tokens` (14), `long_context_output_tokens` (15), `long_context_cache_read_tokens` (16), `long_context_cache_write_tokens` (17), `long_context_cache_write_1h_tokens` (18), `transcript_cost_micro_usd` (19) |

Caveat: 05 §3.4 gives field names from upstream's documentation of the position tables; the task could not check them against upstream's `pub fn` getters from this documentation alone. **Before writing the glue, enumerate the real getter names at the pinned rev** and reconcile this table: in a checkout of upstream at `cb36be43…`, run `grep -nE 'pub fn [a-z0-9_]+\(&self\) -> ' src/metrics/events.rs src/metrics/attrs.rs` (the getters are generated per struct; the struct field list at the paths in the Context table is authoritative). If a name differs, the upstream getter name wins, the golden `.decoded.json` files carry it, and the difference goes in hand-off notes as a contract gap for T16/T17/T24 (09 §5.4 says "exact upstream getter names"). Consumers (T16, T17) read these names; do not rename them in the facade.

### `@gitai/native` (internal; only `@gitai/compat` imports it)
The addon exports plain functions and one class (names are suggestions the facade depends on; the facade is the public contract):

```ts
parseNote(content: string): NativeParsedNote            // sync; same shape as ParsedNote
decodeMetricsBatch(body: Buffer): Promise<NativeDecodedBatch>   // async: napi AsyncTask on the libuv threadpool; takes bytes
eventHash(e: number, t: number, v_json: string, a_json: string): string      // sync
canonicalJson(json: string): string                       // sync
normalizeRepoUrl(raw: string): string | null              // sync
defaultIgnorePatterns(): string[]                         // sync
class IgnoreMatcher { constructor(patterns: string[]); isIgnored(path: string): boolean }   // napi class holding the upstream matcher
claudeSessionKey(uuid: string): string                    // sync
```
Errors cross as thrown `Error` objects with a string `code` (`InvalidNote`, `InvalidBatch`, `Panic`). `NativeDecodedBatch` equals `DecodedBatch` except `ts` is whole unix seconds (`ts_unix_s`), converted to `Date` by the facade.

### Binary (09 §5.4, §10 F4)
`gen-metrics-fixtures --out <dir>` (Rust `[[bin]]` in `server/packages/native`, CI only, not in the runtime image): writes the 8 batch files listed in step 9 plus `bad_events.json`, and a `<name>.decoded.json` for each of the 8 batch files and for `bad_events.json` (the expected `DecodedBatch` JSON, see step 10), into `<dir>` (creating it); exit 0 on success; missing `--out` exits non-zero.

## Interfaces you consume
- The upstream crate `git-ai` at the pinned rev, as a Cargo git dependency of `@gitai/native` only (the pin line is in 09 §1; the addon's Cargo.toml is the only place it appears).
- Nothing from other server packages. (`@gitai/compat` depends on `@gitai/native` only; it may import the `JsonValue` type from `@gitai/core` if T03's skeleton already exports it, otherwise declare the same type locally and say so in hand-off notes; see open questions.)

## Steps
Tests first; each part is separately buildable.

1. **Scaffolding.** `server/packages/native`: `package.json` (`@gitai/native`, `napi` config, scripts `build`, `build:debug`, `test` = `cargo test --no-default-features`), `Cargo.toml` (crate `gitai-native`, `crate-type = ["cdylib", "rlib"]`, a `[[bin]] gen-metrics-fixtures`, `git-ai = { git = "https://github.com/git-ai-project/git-ai", rev = "cb36be43183841dfb378921eeb167469732667ce" }`, `napi`/`napi-derive` 3, `serde`, `serde_json`, `sha2`, `hex`, `clap` for the binary, `tempfile` dev-dependency). `server/packages/compat`: `package.json` (`@gitai/compat`, dependency `@gitai/native` as `workspace:*`), `tsconfig.json` project reference, `src/index.ts`. Add `native:build` to the Taskfile (registration line, see open questions). Only the dependencies in 09 §1 and the Rust crates above (the same set the Rust build used, plus the napi crates) are allowed.
2. **Write the tests first** (table in "Tests to write"), with the seeded note fixtures; check they fail. Then implement steps 3 to 10.
3. **Native glue layout.** Put all logic in napi-free modules (`notes.rs`, `metrics.rs`, `canonical.rs`, `repo.rs`, `ignore.rs`, `session.rs`, `fixtures.rs`) so `cargo test --no-default-features` links and runs without a Node host. The napi wrappers (`binding.rs`, compiled only with the default feature `addon`) are one-line adapters that convert types and call `catch_unwind`.
4. **`parse_note` (glue; spec for `parseNote`)**:
   1. Call `AuthorshipLog::deserialize_from_string(content)`; on error → throw `InvalidNote` with `err.to_string()`.
   2. For each `FileAttestation`, for each `AttestationEntry`:
      - `hash.starts_with("h_")` → skip (known human).
      - `hash.starts_with("s_")` → `session_key = hash.split("::").next()`.
      - otherwise → `session_key = hash` (legacy).
      - For each `LineRange`: `Single(n)` → `(n, n)`; `Range(a, b)` → `(a, b)`. Push `NoteRange { file_path, session_key, start_line, end_line }`.
   3. Sessions: for every distinct AI `session_key` that appears in `ranges`, build `NoteSession` from `metadata.sessions[key]` (s_) or `metadata.prompts[key]` (legacy): `agent = agent_id.tool`, `model = agent_id.model` (an empty string becomes `null`; the literal `"unknown"` stays `"unknown"`), `external_session_id = agent_id.id`, `human_author`. If the key is missing from metadata, still emit a session with all fields `null`. Also emit sessions present in metadata (`sessions` and `prompts`) but with no ranges (an agent session that touched the commit but whose lines were all overwritten) — they matter for session counts.
   4. Sort `ranges` by `(file_path, start_line, session_key)` and `sessions` by `session_key` so output is deterministic.
   5. `human_only = ranges.is_empty()`. `schema_version`, `base_commit_sha` from metadata (raw strings).
5. **`decode_metrics_batch` (glue; spec for `decodeMetricsBatch`)**:
   1. Parse `body` bytes with `serde_json` into a `Value` **in Rust**. Not JSON, not an object, `v` missing or `!= 1`, or `events` not an array → throw `InvalidBatch` (T16 answers 400 and the client retries; a broken batch is a client bug and worth seeing).
   2. For each element `i`: if not an object, or `t` not a u32, or `e` not a u16, or `v`/`a` present but not objects → push `{index: i, error: "<reason>"}` to `errors` and continue. Missing `v` or `a` → treat as `{}`.
   3. Convert `v` and `a` to `SparseArray`. `attrs = <EventAttributes as PosEncoded>::from_sparse(&a)`.
   4. Dispatch on `e`: 1 Committed, 2 AgentUsage, 3 InstallHooks, 4 Checkpoint, 5 SessionEvent, 6 OtelTrace, 7 RewriteCommitted, 8 DaemonIngestAnomaly, 9 TokenUsage, else `unknown` (not an error, ING-003). Call the value type's `from_sparse` with fully qualified syntax (`<CommittedValues as git_ai::metrics::PosEncoded>::from_sparse(&v)`) to avoid ambiguity.
   5. SessionEvent/OtelTrace: upstream requires pos 0 `raw_json` "always present". If it is missing, still decode (`raw_json = null`); T17 decides.
   6. `ts_unix_s = t`; `raw` = the original element; `event_hash = event_hash(e, t, &v, &a)` using the **original** `v`/`a` JSON (not re-encoded structs).
   7. **Serialize to the JS shape**: each upstream public field is read explicitly (hand-listed per struct; a macro may remove repetition). `PosField` states map to absent (not set) / `null` / value. `u64`/`i64` → decimal strings; `u32`, `u16`, `f64` → numbers. **Inside `raw`, any integer outside ±2^53 is also returned as a decimal string** (see open questions; the original request bytes, not `raw`, are what the raw archive stores, D52).
   8. **Run on the threadpool**: expose through a napi `AsyncTask` (`compute` on the libuv threadpool, `resolve` converts). Wrap the compute body in `std::panic::catch_unwind`; a panic becomes a rejected promise with code `Panic`.
6. **`canonical_json`**: recursive; objects → keys sorted ascending by byte order; arrays keep order; numbers as `serde_json` prints them; no whitespace. Don't rely on `serde_json`'s map ordering (feature unification may enable `preserve_order`). `eventHash(e, t, v, a)` from JavaScript passes `v` and `a` as `JSON.stringify` strings and uses the same function.
7. **`repo.rs`**: `normalize_repo_url(raw)` = upstream `.ok()`; the facade's `urlKey(s)` = `s.toLowerCase()` (a pure TypeScript one-liner; no git-ai logic).
8. **`ignore.rs`**: `default_ignore_patterns()` = upstream; the napi class `IgnoreMatcher` calls `build_ignore_matcher(patterns)` once in its constructor and `is_ignored(path)` per call (09 §10 G54). The facade's `isIgnored(path, patterns)` is `ignoreMatcher(patterns).isIgnored(path)`.
9. **`session.rs`**: `claude_session_key(uuid)` = `generate_session_id(uuid, "claude")`.
10. **Fixture generator** `src/bin/gen-metrics-fixtures.rs` (argument `--out <dir>` required): builds events with upstream structs and `MetricEvent::with_timestamp(t, &values, attrs.to_sparse())` (`src/metrics/types.rs:105`), wraps them in `MetricsBatch`, and writes pretty JSON to `<dir>` with the **fixed-key-order pretty printer** the Rust build used (sparse arrays are `HashMap`s, so output order must be made deterministic; the seeded files show the format: top-level keys `events`, `v`; event keys `a`, `e`, `t`, `v`; two-space indent, keys sorted). Fixed timestamps; no randomness. **It must reproduce the 8 seeded batch files byte for byte.** Files:

    | File | Content |
    |---|---|
    | `committed_basic.json` | 1 Committed: `tool_model_pairs=["all","claude::claude-sonnet-4-5"]`, `ai_additions=[12,12]`, `ai_accepted=[10,10]`, `human_additions=3`, `git_diff_added_lines=15`, attrs `repo_url=https://github.com/acme/alpha`, `commit_sha=<40 hex>`, `author="Dev One <dev1@acme.test>"`, `authorship_note` = contents of `tests/fixtures/notes/ai_session.txt` (embed it with `include_str!`) |
    | `committed_human_only.json` | Committed with `tool_model_pairs=["all"]`, `ai_additions=[0]` |
    | `checkpoint_ai.json` | 2 Checkpoint events, `kind=ai_agent`, same session, different files |
    | `session_event_claude.json` | 3 SessionEvent events with Claude JSONL lines (one user message, one assistant message, one tool result), `external_event_id` set |
    | `token_usage_reemit.json` | 2 TokenUsage events, same `(session, model, speed, bucket)`, `emitted_seq` 1 then 2, the second with lower `output_tokens` |
    | `all_event_ids.json` | one event of each id 1–9 |
    | `rewrite_committed.json` | 1 RewriteCommitted, `operation_kind=squash_merge`, `original_commit_shas` with 3 SHAs |
    | `bad_events.json` (not from the encoder; written verbatim from a string constant) | `{"v":1,"events":[<valid committed>, {"t":"oops","e":1}, 7, {"t":1,"e":4,"v":[]}, {"t":1,"e":99,"v":{"0":1}}]}` |

    **New: `<name>.decoded.json` goldens.** For every file above the generator also writes `<name>.decoded.json`: the expected `DecodedBatch` for that file, produced by running the **same glue decode function** (the napi-free one) on the file's bytes and serializing with the same pretty printer. Shape: `{"errors":[{"error":…,"index":…}],"events":[{"attrs":{…},"event_hash":"…","event_id":N,"index":N,"raw":{…},"ts":"<ISO-8601 UTC>","values":{"kind":"committed","values":{…}}}]}` (keys sorted; `ts` as `toISOString()` form with milliseconds, because `Date` has no JSON-neutral form; `u64` as strings; absent fields omitted, explicit nulls as `null`; for `unknown`, `values` is `{"kind":"unknown","event_id":N,"raw":…}`). The facade test serializes its own result the same way and compares (step 14).

    Also update `tests/fixtures/metrics/README.md` by hand: regenerate with `cd server/packages/native && cargo run --release --no-default-features --bin gen-metrics-fixtures -- --out ../../../tests/fixtures/metrics`, and mention the `.decoded.json` goldens and that none are edited by hand.
11. **Facade `@gitai/compat`.** `src/index.ts` re-exports; `src/errors.ts` (`CompatError`: maps a thrown native error by its `code`; `Panic` becomes the function's own code, see open questions), `src/notes.ts`, `src/metrics.ts` (calls `native.decodeMetricsBatch(Buffer.from(body))`, builds `Date` from `ts_unix_s`, maps `kind`), `src/canonical.ts`, `src/repo.ts`, `src/ignore.ts`, `src/session.ts`, `src/runner.ts`, `src/pos.ts`. Lint rules of 09 §9 apply: no `any`, no non-null assertion, no unchecked cast (a cast is allowed only directly after a type guard or zod parse; the addon's output is typed by its generated `index.d.ts`, so the facade needs no cast).
12. **`GitAiRunner.run`** (`src/runner.ts`, `node:child_process` `spawn` with an argument array, never a shell):
    - `spawn(bin, args, { cwd, env, stdio: ["ignore", "pipe", "pipe"] })` where `env` is built from scratch (**never** inherit `process.env` wholesale): `PATH` (from the current process), `HOME=spec.home`, `GIT_TERMINAL_PROMPT=0`, `LANG=C.UTF-8`, `SSL_CERT_FILE` (if set in the current process), then `spec.env` pairs (later entries override).
    - Collect stdout and stderr, keeping at most 1 MiB each (stop appending beyond that; append `…[truncated]` when anything was dropped). Decode as UTF-8.
    - Timer of `spec.timeout_ms`: on expiry `child.kill("SIGKILL")` and resolve `{ timed_out: true, status: -1, ... }` with the output captured so far.
    - `status` = exit code, or `-1` if the process was ended by a signal (`code === null`).
    - A spawn failure (`ENOENT`, `EACCES`) rejects with `CompatError` code `Io`.
    - `version()` runs `git-ai --version` with `cwd` and `home` = `os.tmpdir()` and a 10 000 ms timeout and returns trimmed stdout; a non-zero status rejects with `CompatError` code `Io`.
    - The runner never queues; callers bound concurrency (`WORKER_CONCURRENCY`, 09 §5.4).
13. **Prebuild matrix and build commands** (09 §1): targets `linux-x64-gnu`, `linux-arm64-gnu` (the container images) and `darwin-arm64` (developer laptops); musl and other targets are unsupported.
    - `task native:build` (host build for development and CI jobs): `pnpm --filter @gitai/native build` = `napi build --platform --release` in `server/packages/native` (writes `gitai-native.<platform>-<arch>[-<abi>].node`, the generated `index.js` loader and `index.d.ts`; none of these generated files are committed, they are in `.gitignore`/`.dockerignore` rules T01 owns).
    - CI (T01's workflow, a registration of one job): a matrix `ubuntu-24.04` (linux-x64-gnu), `ubuntu-24.04-arm` (linux-arm64-gnu) run (09 §10.8 TS18: `macos-14`/darwin-arm64 is built locally, not in CI)s `task native:build` and `cargo test --no-default-features`, then runs `pnpm --filter @gitai/compat test` on the Linux x64 job. The image build (T02) runs `napi build --platform --release --target <triple>` in its Rust stage for the architecture it builds and copies the `.node` file next to the compiled `dist/`.
    - Loading: `@gitai/native`'s generated loader picks the file for the running platform; on an unsupported platform it throws a clear error naming the supported matrix.
    - The root `task test:unit` runs `task native:build` first (the vitest tests of `@gitai/compat` need the addon).
14. **Fixture loading in tests**: a helper `fixturesDir()` in `src/test-support/fixtures.ts` returns `process.env.FIXTURES_DIR` if set, else `<repo root>/tests/fixtures/metrics` (resolved from `import.meta.url`; the repo path may contain spaces, do not shell out). Every test whose name starts with `decode` loads batch and golden through it. Name every metrics-decoder test with the prefix `decode` (T44 filters on it with `-t decode`).
15. **Note fixtures** are seeded (`tests/fixtures/notes/`). Do not rewrite them. If one is missing or differs from the table below, restore it from the standard's examples (`reference/git_ai_standard_v3.0.0.md` §1): `human_only.txt` (`---` line then `{"schema_version":"authorship/3.0.0","git_ai_version":"1.7.6","base_commit_sha":"<40 hex>","prompts":{}}`), `ai_session.txt` (one file; `s_c9883b05a2487d::t_9f8e7d6c5b4a32 1-10,15-20` and `s_c9883b05a2487d::t_a1b2c3d4e5f678 25-30`; `sessions` entry for `s_c9883b05a2487d` with `agent_id {tool:"claude", id:"cb947e5b-246e-4253-a953-631f7e464c6b", model:"claude-sonnet-4-5"}`), `mixed_human.txt` (the standard's example with `h_31dce776f88375 35-40` and two files), `legacy_prompts.txt` (a 16-hex legacy hash with a `prompts` record), `invalid.txt` (no `---` divider).
16. Run the generator into `tests/fixtures/metrics/`, confirm the 8 seeded batch files and `bad_events.json` are unchanged (`git diff --stat tests/fixtures/metrics` shows only the new `.decoded.json` files and the README edit), commit, and run the whole test suite.

## Rules and edge cases
- Never crash on client input. Every malformed thing becomes `CompatError` or a per-event error; every Rust entry point is behind `catch_unwind`; a malformed or hostile batch must leave the Node process running (a test proves it).
- Don't re-implement the positional getters or any git-ai parsing in TypeScript or in the glue: always go through upstream `from_sparse` and `AuthorshipLog`, so we interpret values exactly as the CLI's own decoder does (CMP-007, TS2).
- No metrics body is ever `JSON.parse`d in JavaScript; bodies cross as bytes (09 §5.0, TS5).
- `RewriteCommitted` positions 15 and 16 mean different things from Committed's (05 §3.4, ING-008); the typed upstream structs already handle this, and the facade dispatches on `e`.
- `parseNote` must accept notes whose metadata has extra unknown fields (forward compatibility) — upstream deserialization already ignores unknown fields; a test proves it.
- The runner must never inherit the server's environment wholesale (secrets): build the child env from scratch.
- `decodeMetricsBatch` must not block the event loop: it runs on the threadpool (TS8). The small functions are synchronous and tiny.
- No `unwrap()`/`expect()` in Rust outside tests and the generator's `main`; no `!`, `any`, `@ts-ignore` in TypeScript (09 §9 item 3). `cargo clippy -- -D warnings` and `cargo fmt --check` pass.
- Time: the facade never reads the clock; `ts` comes from the event's `t`.

## Tests to write
Test names (the case names and requirement IDs) are unchanged from the Rust build. Layout: vitest unit tests in `server/packages/compat/src/*.test.ts`, run with `pnpm --filter @gitai/compat test`; Rust tests in `server/packages/native/tests/*.rs` and `src/**` (`#[cfg(test)]`), run with `cd server/packages/native && cargo test --no-default-features`.

### Vitest, `@gitai/compat` (they call the built addon; run `task native:build` first)
| Test | Input | Expected | Covers |
|---|---|---|---|
| `note_human_only` | `human_only.txt` | `human_only=true`, `ranges=[]`, `sessions=[]`, `schema_version="authorship/3.0.0"` | NOT-012 |
| `note_ai_session` | `ai_session.txt` | 3 ranges, all `session_key="s_c9883b05a2487d"`: (1,10), (15,20), (25,30); 1 session with `agent="claude"`, `external_session_id="cb947e5b-…"` | NOT-012 |
| `note_skips_known_human` | `mixed_human.txt` | no range with an `h_` key; AI ranges present | NOT-012 |
| `note_legacy_prompt` | `legacy_prompts.txt` | session key = the 16-hex hash; agent from `prompts` | NOT-012 |
| `note_invalid` | `invalid.txt` | throws `CompatError` with `code="InvalidNote"` | NOT-012 |
| `note_unknown_metadata_fields` | `ai_session.txt` with an extra `"future":1` in metadata | parses | NOT-012 |
| `note_sessions_without_ranges_and_without_metadata` (extra) | note with a metadata session that has no ranges; note with a range key absent from metadata | the first still yields a session; the second yields a session with every field `null` | NOT-012 |
| `decode_committed_basic` | `committed_basic.json` bytes | 1 event, `values.kind="committed"`, `pos(values.values.ai_additions)` equals `[12,12]`, `pos(attrs.commit_sha)` set; result equals the `.decoded.json` golden | ING-001 |
| `decode_all_ids` | `all_event_ids.json` | 9 events, `kind`s in id order, no errors; equals golden | ING-001, ING-008 |
| `decode_rewrite_committed_positions` | `rewrite_committed.json` | `operation_kind === "squash_merge"`, 3 original SHAs; equals golden | ING-008 |
| `decode_bad_events` | `bad_events.json` | events at indexes 0 and 4 decoded (4 has `kind="unknown"`, `event_id=99`, not an error); `errors` has indexes 1, 2, 3; equals golden | ING-003 |
| `decode_wrong_type_is_not_set` | a Committed event with `"0": "not-a-number"` at a numeric position and an unknown position `"99": 1` | decoded without error; that field is `null` via `pos` | ING-003 |
| `decode_invalid_batch` | `Buffer.from("not json")`, `{"v":2,"events":[]}`, `{"v":1}` | each rejects with `CompatError` `code="InvalidBatch"` | ING-003 |
| `decode_token_usage_reemit` | `token_usage_reemit.json` | two events, `emitted_seq` `"1"` and `"2"` (decimal strings); equals golden | ING-001 |
| `decode_checkpoint_and_session_events` (extra) | `checkpoint_ai.json`, `session_event_claude.json` | 2 checkpoints with `kind="ai_agent"`; 3 session events, `external_event_id` set; equal goldens | ING-001 |
| `decode_missing_values_and_raw_json` (extra) | an event with no `v` or `a`; a SessionEvent with no position 0 | decode as `{}`; `raw_json` is `null` | ING-003 |
| `decode_out_of_range_ids_are_event_errors` (extra) | `e` of 70000, `t` of 4294967296, negative `t` | per-event errors, batch still decodes | ING-003 |
| `decode_u64_above_2_53_survives_as_string` | batch built as bytes with a TokenUsage `input_tokens` of `18446744073709551615` and an `emitted_seq` of `9007199254740993` | `values.values.input_tokens === "18446744073709551615"` and `emitted_seq === "9007199254740993"` (no rounding); `event_hash` equals the hash of the original text | ING-001, ING-010 |
| `decode_malformed_batches_never_crash` | a list of hostile bodies: empty, a lone `{`, deeply nested arrays (10 000 levels), a 5 MB string, invalid UTF-8, `{"v":1,"events":[null,[],"x",{"t":1,"e":1,"v":{"0":{"0":[[]]}}}]}` | each either rejects with `CompatError` or resolves with per-event errors; the test process is still alive and a following valid decode works | ING-003 |
| `event_hash_stable` | same event with keys in different order | same hash; changing one value changes the hash | ING-010 |
| `event_hash_known_vector` | `e=1,t=1730000000,v={"0":5},a={"0":"1.7.6"}` | equals sha256 hex (via `node:crypto` in the test) of the string `1`, `1730000000`, `{"0":5}`, `{"0":"1.7.6"}` joined with the pipe character | ING-010 |
| `event_hash_matches_decoded` | the `v` and `a` of a decoded fixture event, passed to `eventHash` | equals `DecodedEvent.event_hash` | ING-010 |
| `canonical_json_sorts_recursively_without_whitespace` (extra) | nested objects with unsorted keys and arrays | keys sorted at every level, array order kept, no whitespace | ING-010 |
| `repo_url_cases` | `git@github.com:Acme/Alpha.git`, `https://user:tok@github.com:443/Acme/Alpha.git/`, `ssh://git@github.com/Acme/Alpha`, `not a url` | `https://github.com/Acme/Alpha` ×3 (case preserved), `null` | ING-017 |
| `url_key_lowercases` | `https://github.com/Acme/Alpha` | `https://github.com/acme/alpha` | ING-017 |
| `claude_session_key_vector` | `cb947e5b-246e-4253-a953-631f7e464c6b` | `"s_" + first 14 hex of sha256("claude:cb947e5b-…")` computed in the test with `node:crypto` | OTL-017 |
| `ignore_defaults` | `Cargo.lock`, `web/pnpm-lock.yaml`, `src/main.rs` | ignored, ignored, not ignored | ATT-015 |
| `ignore_matcher_agrees_with_is_ignored` | the same three paths through `ignoreMatcher(defaultIgnorePatterns())` and `isIgnored` | identical answers | ATT-015 |
| `decode_fixtures_dir_override` | set `FIXTURES_DIR` to a temp directory holding a copy of the committed fixtures; call `fixturesDir()` | returns that directory; the `decode_all_ids` logic passes on it | CMP-011 |
| `pos_flattens_not_set_and_null` | `undefined`, `null`, `0`, `""`, `[]` | `null`, `null`, `0`, `""`, `[]` | ING-003 |

### Runner tests (`src/runner.test.ts`, vitest; no stores)
Tests with a fake script always run; tests that need the real binary run only when `GITAI_BIN` points to an existing file, otherwise they are `it.skip` and a notice is written once with `process.stderr.write` (no `console.*`).

| Test | Steps | Expected | Covers |
|---|---|---|---|
| `runner_version` (needs `GITAI_BIN`) | `new GitAiRunner({bin}).version()` | starts with `1.7.7` | REC-007 |
| `runner_timeout` (needs `GITAI_BIN`) | run `["bg","run"]` (long-running) with `timeout_ms: 500` in a temp HOME | `timed_out=true`, `status=-1`, within 2 s | REC-007 |
| `runner_env_cleared` | set `process.env.SECRET_X = "1"` (restored in `finally`); run a tiny wrapper shell script (set as `bin`) that prints `env` | `SECRET_X` is not in stdout; `HOME` equals `spec.home`; `GIT_TERMINAL_PROMPT=0`, `LANG=C.UTF-8` present; a `spec.env` pair is present | REC-007 |
| `runner_truncates_and_reports_exit_code` (extra) | fake script writes 2 MiB to stdout and exits 3; a second kills itself with a signal | stdout length near 1 MiB and ends with `…[truncated]`; `status=3`; signal case `status=-1` | REC-007 |
| `runner_spawn_failure_is_io_error` (extra) | `bin` is a nonexistent path | rejects with `CompatError` `code="Io"` | REC-007 |

### Rust, `@gitai/native` (`cargo test --no-default-features`)
| Test | Input | Expected | Covers |
|---|---|---|---|
| `fixtures_up_to_date` | run the generator (via `CARGO_BIN_EXE_gen-metrics-fixtures`) into a temp dir | byte-identical, file for file, to the committed `tests/fixtures/metrics/` (batch files, `bad_events.json` and every `.decoded.json`); fails if upstream encoding or the decoder's output drifts. It reads the committed directory, not `FIXTURES_DIR` | CMP-007, CMP-011 |
| `fixtures_dir_override` | set the directory through the pure helper `fixtures_dir_from(Option<OsString>)` to a temp dir produced by the generator | returns that dir; decoding `all_event_ids.json` there through the glue function gives 9 events | CMP-011 |
| `generator_requires_out` | run the generator with no arguments | non-zero exit and a usage message | CMP-011 |
| `uses_pinned_upstream` | read `server/packages/native/Cargo.toml` | the `git-ai` dependency has `rev = "cb36be43183841dfb378921eeb167469732667ce"` | CMP-007 |
| `glue_does_not_panic_on_hostile_input` | feed the same hostile bodies as the vitest crash test, and a deliberately panicking closure through the `catch_unwind` wrapper | no unwinding past the wrapper; the panic becomes the `Panic` error value | ING-003 |
| `u64_values_serialize_as_strings` | decode a TokenUsage with `input_tokens = u64::MAX` | the serialized value is the decimal string `"18446744073709551615"`; `u32` fields are numbers | ING-001 |
| `three_state_fields` | decode `{"0": null}` and `{}` for a nullable position | explicit null serializes as `null`, not-set as an absent key | ING-003 |
| `getter_names_match_05` | for each event id, serialize an event with every position set | the property names equal the table in "Property names per event id" (adjusted after the upstream enumeration) | ING-001 |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass: `task native:build` exits 0; `pnpm --filter @gitai/compat test` exits 0; `cd server/packages/native && cargo test --no-default-features` exits 0. With `GITAI_BIN=/path/to/git-ai` set, `runner_version` and `runner_timeout` run (not skipped) and pass (CI sets it inside the worker image built by T02; with it unset they are listed as skipped with a printed notice).
- [ ] `cd server/packages/native && cargo run --release --no-default-features --bin gen-metrics-fixtures -- --out /tmp/fx` exits 0 and `diff -r /tmp/fx ../../../tests/fixtures/metrics` reports only `Only in ../../../tests/fixtures/metrics: README.md`.
- [ ] `FIXTURES_DIR=/tmp/fx pnpm --filter @gitai/compat test -- -t decode` exits 0 and runs at least 7 tests.
- [ ] `tests/fixtures/notes/*.txt` (5 files), `tests/fixtures/metrics/*.json` (8 batch files, `bad_events.json`, and 9 `.decoded.json` goldens) plus `README.md` are committed; the 8 seeded batch files are byte-identical to the seeded versions.
- [ ] A u64 above 2^53 in a metrics value arrives as an exact decimal string (`decode_u64_above_2_53_survives_as_string`), and a malformed batch never crashes the process (`decode_malformed_batches_never_crash`, `glue_does_not_panic_on_hostile_input`).
- [ ] The public API of `@gitai/compat` matches 09 §5.4 plus the G54 items: `pnpm --filter @gitai/compat exec tsc -b` exits 0 and `dist/index.d.ts` exports every name in "Interfaces you provide". No file other than `server/packages/native/**` is Rust.
- [ ] No git-ai parsing, decoding or rewrite logic exists in TypeScript: the facade contains no note-format or position-decoding code (reviewable by reading `src/`).
- [ ] `task fmt` and `task lint` exit 0 (09 §9: includes `cargo fmt --check` and `cargo clippy -- -D warnings` for the native package).
- [ ] Hand-off notes filled in (including any vendored upstream items and the answers to the open questions below); the PR description lists the Implements IDs, and its Evidence block is the real, unedited output of the Definition-of-done commands above, run on a committed tree.

## Out of scope
- Writing anything to databases (T14, T16). Deciding what is an AI line in a commit diff (T24). Running `ci local merge` with the right flags (T33). The drift workflow itself (T44). Publishing `@gitai/native` to a registry.

## Hand-off notes (for the readers of T06's output)
- T14: store `ParsedNote.ranges` as `note_ranges` and `sessions` as `note_sessions`; `human_only` notes still get a `notes` row (that's how a commit becomes `tracked`, D38). `schema_version` is the raw metadata string; use it to set `notes.parse_status = 'legacy'` for any value other than `authorship/3.0.0` (NOT-012 acceptance 4). A note with only `h_` lines is `human_only = true`; known-human lines are not returned (they count as human like untracked ones, 07 §1.2). `tests/fixtures/notes/` is add-only for you.
- T16: use `DecodedEvent.event_hash` for every fact row and `raw` for `gitai_events_raw`; return `errors` as `{"errors":[{"index":i,"error":msg}]}` (05 §3.5). `kind: "unknown"` events are stored in `gitai_events_raw` only and never reported as errors. A SessionEvent or OtelTrace with no position 0 decodes with `raw_json` = `null`. `raw` holds transcript text for SessionEvent: apply the D25 exclusion before archiving (C1) and null position 0 in `gitai_events_raw` (G6). Every `u64` value is a decimal string: insert into ClickHouse `UInt64` columns as strings, and use `toSafeInt` only where a value is known to be small.
- T17: `claudeSessionKey(uuid)` matches the key git-ai writes in notes for Claude Code sessions.
- T24 and T07: use `defaultIgnorePatterns()` and build the matcher once with `ignoreMatcher(patterns)`, then call `.isIgnored(path)` per path (09 §10 G54); never use the upstream matcher directly and never call `isIgnored(path, patterns)` in a loop.
- T33: `GitAiRunner` kills only the direct child on timeout. A git-ai process that spawned others (for example `bg run`) may leave them running, so run it in the sandbox with pod limits and time limits as G28 says.
- T44: the generator flag is `--out <dir>`; decoder tests are named `decode*` and honour `FIXTURES_DIR`; `fixtures_up_to_date` (Rust) compares the generator's output byte for byte with `tests/fixtures/metrics/` and is the cheap drift signal (it reads the committed directory). Build the generator against upstream HEAD by overriding the `git-ai` dependency's `rev` (T44 decides how).
- T02: the Rust stage of the image builds `@gitai/native` for the image architecture and the pinned `git-ai` binary; CI must run the runner tests with `GITAI_BIN` set so `runner_version` and `runner_timeout` are exercised.
- Contract gap for the integrator (from the Rust build, still true): `tests/fixtures/notes/` is not in 09 §2; it is recorded in 09 §10 G5 and owned here (add-only).

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
Decisions 09 does not make, each with a suggested default. Record the chosen answer in the hand-off.
1. **`CompatError` and a native panic. RESOLVED (09 §5.4): `CompatError.code` has a fourth value, `"Native"`, for a panic or load failure caught at the napi boundary.** The addon throws it; the facade passes it through unchanged (message prefixed `internal error:`, logged by the caller).
2. **`raw` and integers above 2^53.** `DecodedEvent.raw` is a `JsonValue`, which cannot hold a large integer exactly. Suggested default: integers outside ±2^53 inside `raw` are returned as decimal strings, and the raw archive (D52, `gitai_events_raw`) is written from the original request bytes, not from `raw`.
3. **Per-event field names. RESOLVED 2026-12-02 (09 §5.4): at the pinned rev the `*Values` structs expose `pub` fields of type `PosField<T>` (no getters, no `Serialize`); read the fields directly and list them per struct from `src/metrics/events.rs`. The text below says "getter" where it means "public field".** The property-name table is derived from 05 §3.2 and §3.4. The exact upstream getter names must be enumerated from upstream source at the pinned rev (command in "Property names per event id"); where they differ, upstream wins. 09 §5.4 says "exact upstream getter names" and "T06 lists them per event id", so this task file is where the list lives.
4. **Native testing without a Node host.** A napi cdylib normally does not link under `cargo test`. Suggested default: napi-free logic modules, wrappers behind the default feature `addon`, and tests run with `--no-default-features` (as written in Steps). If the owner prefers a different split, change the commands in 09 §8.1 and this file together.
5. **Taskfile and CI lines.** `native:build` (and `native:test`) are Taskfile targets and the three-platform build matrix is a CI job; both live in T01-owned files. The registration-line exception (09 §10 A4) allows adding single lines; if T01 already created them, use them as they are. The `task test:unit` dependency on `native:build` is also a one-line registration.
6. **Prebuilt binaries are not committed.** Suggested default: build on demand (`task native:build`, CI matrix, image build stage). A consumer who wants committed prebuilds needs the owner's decision (repo size, review of binaries).
7. **`JsonValue` type.** 09 §5.0 exports `JsonValue` from `@gitai/core`, but `@gitai/compat` must not depend on `@gitai/core` if that creates a cycle with T03's placeholder modules. Suggested default: declare the identical `JsonValue` type in `@gitai/compat` (`src/types.ts`) and export it; it is structurally the same, so callers mix them freely.
8. **`ts` in the goldens.** `Date` has no JSON form; the goldens use ISO-8601 with milliseconds (`new Date(t*1000).toISOString()`). 09 §5.4 says only "the expected `DecodedBatch` JSON".
9. **Subprocess process group.** `GitAiRunner` kills only the direct child (as the Rust build did, T06-R2). Suggested default: unchanged; T33 sandboxes. Spawning detached and killing the process group would be stricter but is a behaviour change.
10. **`eventHash` from JavaScript values.** The facade's standalone `eventHash(e, t, v, a)` receives already-parsed JavaScript values, so integers above 2^53 in `v` or `a` would already be rounded. This is acceptable because the ingest path always uses `DecodedEvent.event_hash` computed from the original bytes; the standalone function exists for tests and for callers with small values.

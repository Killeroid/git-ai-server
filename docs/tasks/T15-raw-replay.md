# T15 — Durable ingest replay (`raw/` → ClickHouse and Postgres)

> Incorporates 09 §10 amendments: B2, C1, G34, G35, G36, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M3 |
| Wave | 7 |
| Size | S |
| Depends on | T14, T16 |
| Blocks | T43 |
| Implements | ING-013, ADM-011 |
| Branch | `task/T15-raw-replay` |

**Goal:** An admin endpoint and a `replay-raw` subcommand of the api binary re-ingest archived `raw/` batches for a time range through the live pipelines, without re-archiving and without duplicates.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` exits 0 including `t15_replay` (truncate ClickHouse, replay, identical counts); `task test:e2e -- -k T15` exits 0.

## Goal
Every upload batch is archived to Blob `raw/` before the api acknowledges it (D52). This task makes that archive useful: an admin endpoint and a CLI subcommand re-ingest a time range of archived batches through the same pipelines as live traffic, without re-archiving and without creating duplicates. After a ClickHouse disk loss, "restore the last backup, then replay `raw/` since the backup" brings the data back.

## Read first
- `SPECS.md` §6 ING-012, ING-013 (durable ingest and replay).
- `09-build-contracts.md` §3.2 (`raw_batches`), §3.6 (`raw/` key format), §4.2 (`POST /v1/admin/raw/replay`), §5.1 (`RawArchive.get`), §5.9 (`defineRoute`, resolvers), §9, **§10 B2 (`admin:replay` scope), C1 (archive after prompt exclusion)**, §10.8 (TS1 to TS9).
- "Interfaces you provide" in `tasks/T14-notes-api.md` (`ingestNotesBody`, `PrincipalRef`) and `tasks/T16-metrics-ingest.md` (`ingestMetricsBody`, `ingestLogsBody`, `IngestPrincipal`); "Hand-off notes" in `tasks/T12-api-keys-auth.md` (meaning of `principal_id`).
- `02-decisions.md` D52; `03-architecture.md` §5 (ClickHouse restore = backup + replay).

## Context
- `raw_batches(id, org_id, kind, blob_key, size_bytes, principal_id, received_at, replayed_at, held_for_person_id NULL, held_until NULL)`; `kind` is one of `metrics`, `notes`, `logs`, `otlp_metrics`, `otlp_logs`, `otlp_traces`, `cas`, `bundle`; keys are `raw/{org_id}/{kind}/…`, and held uploads of pending people live under `raw/pending/{person_id}/{kind}/…` (09 §10 G35 item 8, G36 item 10). Blob objects are gzip-compressed request bodies.
- **Multiple orgs (09 §10 G34, G36 item 10).** A batch is replayed into its own `org_id`, inside `db.withOrg(stores, batch.org_id, …)`. Range replay never touches held batches (`held_for_person_id IS NOT NULL`); those are released one at a time by T48's `pending_release` through the internal route below. The admin route replays only the request's org; the CLI takes `--org <slug or id>` (default: every org).
- `principal_id` is either an `api_keys.id` (key principals) or a `people.id` (user principals). Resolve in that order. A key with scope `notes:reconcile` replays notes as `server_reconcile`; anything else as `client`.
- Live pipelines are idempotent: ClickHouse ingest tables are `ReplacingMergeTree` keyed by `event_hash` (T16, T17, 09 §10 C2). For notes, `ingestNotesBody(.., archive=false)` runs T14's replay mode, which skips any entry whose content already exists in any version of that SHA. So replaying a batch that is already stored changes nothing.
- The `X-Distinct-ID` (install id) of the original request isn't archived; replay passes `install_id = null` (only `client_installs` freshness is affected).
- What is in the archive (09 §10 C1): metrics batches are archived **after** prompt exclusion (the canonical post-exclusion batch), so the archive never holds prompts from excluded repos; notes and logs batches are archived as received. Replay feeds the stored body (as bytes, never `JSON.parse`d first for metrics, 09 §5.0) back through the same `ingest*Body` function with `archive=false`; in that mode the body is used as given and exclusion is **not** applied again (09 §10 C1: the archived metrics body is already the post-exclusion batch, so replay produces the same `event_hash` values as the live upload).

## You own
- `server/packages/api/src/routes/raw_replay.ts` (replace T08 stub; also serves `POST /internal/held-batches/{batch_id}/release` (T15, module `routes/raw_replay.ts`; service key with scope `ingest:replay`; in-cluster only, never routed by the ingress), which T48's `pending_release` job calls per held batch: it replays the batch into the request's org with `replayBatch`, sending OTLP kinds through T19's `otlpProxy.forward`, then deletes the blob and the `raw_batches` row; 09 §10 G36 item 10)
- `server/packages/api/src/replay.ts` (the range replay: `run` and `cliMain`)
- A subcommand `replay-raw` in the api binary: add one `commander` registration line in `server/packages/api/src/main.ts` that calls `replay.cliMain` (a single registration line in T08's file, allowed by 09 §10 A4; mention it in hand-off)
- `server/packages/api/test/t15_*.int.test.ts`, `tests/e2e/test_T15_*.py`

## Interfaces you provide
```ts
// @gitai/api: src/replay.ts
export interface ReplayRequest { kind: RawKind; from: Date; to: Date; org: Uuid | null /* null = every org (CLI only) */ }
export interface ReplayReport { batches: number; events: number; failed_batches: Uuid[] }
/** Calls replayBatch per batch; skips held batches (held_for_person_id set); org selects one org, null = all (09 §10 G36 item 10). Throws AppError. */
export function run(stores: Stores, req: ReplayRequest): Promise<ReplayReport>;
// also used by the internal release route (09 §10 G36 item 10)
export function replayBatch(tx: Tx, batch: RawBatch, org: Uuid): Promise<number /* events */>;
/** Parses --kind/--from/--to/--org, builds Stores from loadConfig(), prints the report as JSON; resolves to the process exit code (0, or 1 if any batch failed). */
export function cliMain(args: string[]): Promise<number>;
```
HTTP: `POST /v1/admin/raw/replay` body `{"kind":"metrics"|"notes"|"logs","from":"<rfc3339>","to":"<rfc3339>"}` → `200 {"batches": n, "events": m, "failed_batches": ["<uuid>", …]}` (`errorShape: "api"`). Accepted callers (09 §10 B2): an org admin web session (`requireOrgAdmin`, CSRF header required), **or** an `X-API-Key` whose key has scope `admin:replay` (used by T43's restore drill). Anything else → 401/403. `ReplayReport` serialises with `failed_batches` added to the `{batches, events}` shape in 09 §4.2.
CLI: `node server/packages/api/dist/main.js replay-raw --kind metrics --from 2026-11-01T00:00:00Z --to 2026-11-02T00:00:00Z` (dev: `pnpm --filter @gitai/api exec tsx src/main.ts replay-raw …`) prints the report as JSON and exits 0 (1 if any batch failed).

## Interfaces you consume
- T14 `ingestNotesBody(stores: Stores, org: Uuid | null, p: PrincipalRef, body: Uint8Array, archive: boolean): Promise<UploadOutcome>` (`@gitai/api` `src/ingest/notes.ts`), called with `org = batch.org_id` and `archive = false` (09 §10 G39). It throws `IngestError` (or `AppError`) on failure.
- T16 `ingestMetricsBody(stores: Stores, p: IngestPrincipal, install_id: string | null, body: Uint8Array, archive: boolean, batch_id: Uuid | null): Promise<MetricsOutcome>` and `ingestLogsBody(..)` with the same parameters (`src/ingest/metrics.ts`, `src/ingest/logs.ts`), called with `install_id = null`, `archive = false`, `batch_id = raw_batches.id` so replayed rows keep their lineage (`gitai_events_raw.batch_id`).
- T12 `cliPrincipal` and `requireScope(p, "admin:replay")` for the key path, `requireOrgAdmin` for the session path (09 §5.9, 09 §10 G36 item 1).
- T03 `RawArchive.get(blob_key)`, `audit.record`, `db.withOrg`, `db.withPlatform`.
- T19 `otlpProxy.forward` (used only by the internal release route).

## Steps
1. Validate the request: `from < to`; range ≤ 7 days (`400 invalid_request` otherwise, message "Replay at most 7 days per call"). Unknown `kind` → 400.
2. Select batches (with `db.withPlatform` when `org` is null, else `db.withOrg(org)`): `SELECT id, org_id, blob_key, principal_id FROM raw_batches WHERE ($1::uuid IS NULL OR org_id=$1) AND kind=$2 AND held_for_person_id IS NULL AND received_at >= $3 AND received_at < $4 ORDER BY received_at, id` (Kysely, same predicate); each batch is then replayed inside `db.withOrg(stores, batch.org_id, …)`. More than 20 000 rows → `400` ("Narrow the range").
3. Resolve each distinct `principal_id` once:
   - `api_keys` row → notes: `PrincipalRef{principal_id: key.id, principal_type: "service", reconcile: scopes includes "notes:reconcile"}`; metrics/logs: `IngestPrincipal{principal_id: key.id, person_id: key.person_id, is_service: principal_type != "personal", org_id: batch.org_id}`.
   - else `people` row → notes: `PrincipalRef{principal_id: person.id, principal_type: "user", reconcile: false}`; metrics/logs: `IngestPrincipal{principal_id: person.id, person_id: person.id, is_service: false, org_id: batch.org_id}`.
   - else (deleted) → service principal with no person, `reconcile=false`.
4. For each batch, sequentially: `RawArchive.get` → gunzip (`node:zlib`) → call the matching `ingest*Body(.., archive=false)` (metrics and logs also get `batch_id = id`; notes take no `batch_id`). Count events (`entries.length` for notes, `events.length` for metrics/logs). On error push the id to `failed_batches` and continue. On success `UPDATE raw_batches SET replayed_at = $now WHERE id = $1`, where `$now` is `stores.clock.now()` (never SQL `now()`).
5. Audit `raw.replay` with the request and the report (no content).
6. HTTP handler: accept the two caller types in Interfaces you provide (try `X-API-Key` first: if present it must resolve to a key with `admin:replay`, else 403; otherwise require `requireOrgAdmin` with the CSRF header; the request org is the replay scope). Run synchronously; give this route a 15-minute request timeout (see TypeScript notes, question 1).
7. CLI subcommand `cliMain`: parse `--kind`, `--from`, `--to` and optional `--org` (`commander`, §1), build `Stores` from `loadConfig()` and `connectStores`, call `run`, print the report as JSON, close the stores, return exit code 0 or 1.

## Rules and edge cases
- Replay never writes to `raw/` (no archive loops).
- Replay of notes re-runs precedence rules; it must not make an older version current over a newer one. T14's replay mode (`archive=false`) skips content already present in any version, so replaying an old batch is a no-op.
- Corrupt gzip or missing blob → batch counted as failed, not a 500.
- Don't load all bodies into memory at once; one batch at a time.
- Logs are structured (`log.info({ org_id, batch_id, kind, bytes }, "replay batch")`), never body content.

## Tests to write
Name each test as below and put the SPECS ID it proves in a comment above it. Test case names are unchanged from the Rust-era file.

Integration (`server/packages/api/test/t15_replay.int.test.ts`; run with `pnpm --filter @gitai/api exec vitest run test/t15_replay.int.test.ts`):
1. `replay_after_clickhouse_loss` (ING-013 AC1): upload `mixed_all_ids.json` via the live endpoint; `TRUNCATE TABLE gitai.gitai_events_raw` and `gitai.fact_committed`; replay the day → counts restored exactly (`FINAL` counts equal the pre-truncate counts).
2. `replay_is_idempotent` (ING-013 AC2, ADM-011 AC1): replay the same range twice without truncating → no count changes; `replayed_at` set.
3. `replay_notes_no_new_versions` (ING-013): upload notes; replay → `note_versions` count unchanged.
4. `replay_notes_restores_deleted` (ING-013): delete `notes`, `note_versions`, `note_sessions`, `note_ranges` rows for one SHA; replay → the note and its ranges are back with `source` preserved (`server_reconcile` for a worker-key batch).
5. `range_limits` (ING-013): 8-day range → 400; `from >= to` → 400.
6. `missing_blob_counts_failed` (ING-013): delete one blob → report lists that batch id in `failed_batches`; others replayed.
7. `admin_only` (ING-013 AC3): member session → 403; admin session without the CSRF header → 403; a service key without `admin:replay` → 403; a service key with `admin:replay` → 200.
7a. `replay_does_not_rearchive` (ING-012): `raw_batches` row count is the same before and after a replay.

E2E (`tests/e2e/test_T15_replay.py`, unchanged Python):
8. `test_replay_endpoint` (ING-013): a `dev_user` makes an AI-assisted commit so a metrics batch is uploaded; wait for `fact_committed` to have the commit; `stack.admin` posts `/v1/admin/raw/replay {"kind":"metrics","from":<today 00:00Z>,"to":<now + 1 min>}` → 200 with `batches ≥ 1`, `failed_batches = []`; `ch_query("select count() from gitai.fact_committed final")` is unchanged.

## Definition of done
- [ ] All tests listed in "Tests to write" exist with those names and pass.
- [ ] `task test:integration` exits 0, and its output shows `t15_replay.int.test.ts` with all tests passed (test 1 demonstrates "truncate ClickHouse tables → replay → identical counts").
- [ ] `task test:e2e -- -k T15` exits 0 (1 passed).
- [ ] With `task stack:up` running and some uploads made: `docker compose -f deploy/compose/compose.yaml --env-file deploy/compose/.env exec api node server/packages/api/dist/main.js replay-raw --kind metrics --from <today>T00:00:00Z --to <tomorrow>T00:00:00Z` exits 0 and prints JSON with `"failed_batches":[]`.
- [ ] `task fmt`, `task lint` and `task test` exit 0 (09 §9 items 1–2), and the rest of 09 §9 holds.
- [ ] Hand-off notes filled in; the PR description lists the Implements IDs, and its Evidence block is the real, unedited output of the Definition-of-done commands above, run on a committed tree (never retyped or summarised).

## Out of scope
ClickHouse backup and restore tooling (T43), retention deletion of `raw/` objects (T41), background/async replay jobs.

## Hand-off notes
- T43's restore drill: restore the latest `clickhouse-backup`, then replay each kind from the backup time to now, one day per call, either with the `replay-raw` subcommand inside the api container or with `POST /v1/admin/raw/replay` and an org key that has scope `admin:replay` (09 §10 B2).
- One registration line added to T08's `main.ts` for the `replay-raw` subcommand (09 §10 A4).
- SPECS defect to report: IDN-033 says `/v1/*` routes accept only the session cookie, with no exception for `/v1/admin/raw/replay`, but 09 §10 B2 defines the `admin:replay` key scope for it. This task follows 09 §10 B2.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
1. **15-minute route timeout.** Rust used a per-route `tower_http::timeout`. In Fastify the server-wide `requestTimeout` and `connectionTimeout` are set by T08. Suggested default: the handler calls `ctx.req.raw.setTimeout(15 * 60_000)` and the route is documented as long-running; if T08's server `requestTimeout` is lower, T08 must raise it for this one route (a registration-level option on `defineRoute`, not in 09 §5.9 today). Report as a contract gap if `defineRoute` has no such option.
2. **Signatures of other tasks.** `ingestNotesBody`, `PrincipalRef` and `UploadOutcome` are T14's; their TypeScript forms above follow the §5.0 mapping (camelCase, `T | null`, throws instead of `Result`). If T14's converted file spells them differently, T14 wins and this task follows it.
- **Audit 2026-12-02: item 1 is RESOLVED.** `defineRoute` now has `timeout_ms?` (09 §5.9); use it for the 15-minute route instead of calling `req.raw.setTimeout` yourself.

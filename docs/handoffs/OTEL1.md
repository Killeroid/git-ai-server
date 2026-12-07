# OTEL1 hand-off

## Built
Per-data-point de-duplication of the OTel data (docs/questions/T18-q3.md, owner-approved 2026-12-03).

- `server/migrations/clickhouse/1806_otel_point_key_tables.sql`: creates `<name>_v2` for the seven `gitai.otel_*` tables and the four Claude Code fact tables as `ReplacingMergeTree` with a key column computed by the table itself (`PointKey` / `RowKey`, `FixedString(16) MATERIALIZED sipHash128(...)`).
- `1807_otel_point_key_backfill.sql`: `INSERT INTO <name>_v2 SELECT * FROM <name>` (the key is computed on insert).
- `1808_otel_point_key_swap.sql`: per table `EXCHANGE TABLES <name> AND <name>_v2` (atomic, the name never disappears), then `RENAME TABLE <name>_v2 TO <name>_pre_otel1`. The old tables are KEPT as `<name>_pre_otel1` (recovery path); there is no drop in this release (a later migration drops them; follow-up).
- Where the key is computed: in the target table (MATERIALIZED column), not in the views. Every insert path therefore yields the same key from the same stored columns: the landing scrub views (1804), the quarantine replay (`otel_quarantine_replay`, explicit column list, no change to the job), the fact views (1802) and the backfill. No view, collector config, exporter schema or worker code changed. Checked on ClickHouse 25.8: the views refer to tables by name and keep working through the `RENAME` (rows inserted afterwards reach the new tables and the facts), so none is re-created.
- Block-level dedupe (`non_replicated_deduplication_window = 1000`, `deduplicate_blocks_in_dependent_materialized_views`) is kept on the new tables.
- Sorting keys: metrics `(ServiceName, MetricName, toUnixTimestamp64Nano(TimeUnix), PointKey)` with `PRIMARY KEY` the prefix; logs `(ServiceName, TimestampTime, PointKey)`; traces `(ServiceName, SpanName, toDateTime(Timestamp), PointKey)`; facts `(org_id, tool, ts, session_id, RowKey)`. The old metrics key held the raw `Attributes` map: it is gone from the sorting key because a map in another order would not collapse (attributes keep their bloom filter indexes). TTL, partitioning, codecs and indexes are copied from 0402 by a generator.

## The key definition and why
All keys are `sipHash128(tag, ...)` over STORED (scrubbed) columns, so a live row and a replayed row of the same point have the same key. The attribute columns enter as the values of a FROZEN list of attribute keys read by name (`attrs['k']`), not as the whole map: map order is irrelevant, and an attribute the allow-list gains later (`effort`, `query_source`, `start_type`, `speed`, `service.version`, ...) does not change the key of any point (OTEL2 safe). Only the org stamp of the resource enters (`ResourceAttributes['gitai.org_id']`): the replay's `gitai.replay_job` / `gitai.replay_src` and every other resource key stay out, so a replay of an already copied set dedupes. `ServiceName` and `gitai.auth.subject` (the identity the pipeline stamps) are in every key, so different people and different orgs never collapse.

| Signal | Columns in the key |
|---|---|
| `otel_metrics_sum` | org, ServiceName, MetricName, [gitai.auth.subject, session.id, user.email (with resource fallback), model, type, tool_name, decision, source, language, vcs.repository.url.full, effort, query_source, start_type, speed, skill.name, resource service.version], StartTimeUnix, TimeUnix, Value, Flags, AggregationTemporality, IsMonotonic |
| `otel_metrics_gauge` | the same head, Value, Flags |
| `otel_metrics_histogram` | the same head, Count, Sum, BucketCounts, ExplicitBounds, Flags, Min, Max, AggregationTemporality |
| `otel_metrics_exponential_histogram` | the same head, Count, Sum, Scale, ZeroCount, Positive/Negative offset and bucket counts, Flags, Min, Max, AggregationTemporality |
| `otel_metrics_summary` | the same head, Count, Sum, quantile and value arrays, Flags |
| `otel_logs` | org, ServiceName, Timestamp (ns), TraceId, SpanId, SeverityNumber, Body, [the frozen list of section I1 below (identity, discriminators, OTEL2 candidates)] |
| `otel_traces` | org, ServiceName, Timestamp (ns), TraceId, SpanId, ParentSpanId, SpanKind, [gitai.auth.subject, session.id], Duration, StatusCode (events and links are never stored, so there are no sub-rows) |
| `fact_*` | a tag and every column except `person_id` (always NULL, set at query time): the fact row is the identity, so legacy rows and later resends match |

Reasoning per signal:
- Metrics are delta sums in the real recording (aggregationTemporality 1). Identical (series, StartTimeUnix, TimeUnix, value) is a duplicate (a gauge or a delta point reported twice at the same instant). Two points of one series at different times are different points, as are two cumulative values at different times. The value fields are in the key, so a different value at the same instant is kept, never silently dropped.
- Logs: `event.sequence`, `prompt.id`, `request_id`, `tool_use_id` are in the frozen list but not allow-listed yet, so they are empty today; OTEL2 adds them and they then separate events that share a nanosecond. A point stored before OTEL2 and resent after it has those attributes filled and gets another key (a resend across that boundary can double count once; resends are retries, seconds to minutes apart). Chosen over leaving them out because Claude Code logs carry `event.sequence` per session, the strongest dedupe component.
- Traces: `TraceId`+`SpanId` identify a span; the remaining columns make it safe for sources without ids.
- Facts: the row content is the key. Two genuinely different points would collapse only if they map to the same millisecond, the same session, email and values.
- Residual: equal rows that are not points of the same export (two Claude Code processes with identical session, email, model, instant and value) collapse. Not realistic for session-scoped data.

## Behaviour of the migration
- The runner applies the three files in order and records each. 1806 is `CREATE ... IF NOT EXISTS`; 1807 is repeatable (it re-inserts the same keys, collapsed by the engine or dropped by block dedupe; tested with `insert_deduplicate = 0`); 1808 is loud and recoverable (below).
- Existing data: all distinct rows and all sums carry over (integration test). The copy is one block per table, so within the copy rows that are exact duplicates collapse on insert (`optimize_on_insert`); duplicates that were stored in separate insert blocks of the old tables persist in the new ones until a merge, and FINAL hides them.
- Window and delta re-copy: rows that reach an old table after the 1807 copy and before the 1808 swap are not in the new table. Run `api migrate` with the collector at 0 replicas (runbook in deploy/otel-collector/README.md). After the swap, bring them over with the delta re-copy (safe at any time: the key makes a repeated copy collapse): `INSERT INTO gitai.<name> SELECT * FROM gitai.<name>_pre_otel1 WHERE <time column> > (SELECT max(<time column>) FROM gitai.<name>)`, with `TimeUnix` for the metrics tables, `Timestamp` for logs and traces, `ts` for the facts; a full `INSERT ... SELECT * FROM <name>_pre_otel1` is also safe. The migration client's request timeout is 30 s and the runner has no per-file setting: a table too big for one statement is copied by hand (same statement) before `api migrate`.

## Reading rule (Cube / T35 and every reader)
**Read `gitai.otel_*` and `gitai.fact_edit_decisions`, `fact_cc_cost`, `fact_active_time`, `fact_cc_api_errors` with `FINAL`.** Without it a retry that the collector batched differently is visible twice until a background merge. T35: the Cube models for these cubes need `FINAL` in their `sql_table`/SQL (or an equivalent `SELECT ... FINAL` subquery). T50, T41 (erasure counts) and any SQL in `server/packages` that reads these tables: same rule. `grep` today finds no reader in `server/packages` or `deploy/cube` besides the replay job and discovery (they write or read quarantine only).

## Tested how
- `server/packages/core/test/otel1_point_key.int.test.ts` (ClickHouse, 67 tests): migration on a database with data (old schema to 1805, rows via the landing views, then 1806 to 1808: counts, sums, no helper table, views still feed the facts, a resend collapses, second run applies nothing); the backfill re-run; and for each of the seven signals: equal point twice, other attribute order, replay markers, an allow-list attribute added later, another person, another session, another org, one nanosecond later, another value.
- `tests/e2e/test_OTEL1_point_dedupe.py`: a request retried with another batch composition; a resend with one extra point adds only that point; a reordered resend; identical points of two people and of two orgs both count; replay of a doubly quarantined set and a later second replay (OTL-014); the REAL Claude Code 2.1.331 recording posted twice with other requests in between (all three signals, FINAL counts equal the single post). The T18 test `test_T18_unmerged_identical_repost_counts_once` is unchanged and still passes.
- `core/test/migrate.int.test.ts`: the engine and sorting key of the 11 tables are asserted; no `_v2` table remains and the 11 `_pre_otel1` tables exist.
- Evidence: see the PR block below.

## Deviations
- The key lives in a MATERIALIZED column of the target table, not in the materialized views (the task suggested the views): one definition for the live path, the replay, the facts and the backfill. Same effect, no view edit.
- Four fact tables were rebuilt too: their views insert a row per incoming point without knowing earlier rows, so de-duplicating only `otel_*` would not stop token, cost and session facts from being doubled.

## Contract gaps and questions
- docs/questions/OTEL1-q1.md: the 09 section 3.4 amendment (engines, sorting keys, `FINAL` reading rule, migration numbers 1806 to 1808; CHU1 renumbers) for the orchestrator to write.
- `core/test/migrate.int.test.ts` `migrate_cli_exit_codes` fails in a worktree without the built native addon (`@gitai/native`); unrelated to OTEL1.

## Follow-ups
- T35 / T50 / T41: `FINAL` on every read of the eleven tables (above).
- OTEL2: the frozen attribute lists live only in migration 1806 (`PointKey` expressions); allow-list growth needs no change there. Replacing `app.version` by `service.version` changes nothing in the key. `event.sequence`, `prompt.id`, `request_id`, `tool_use_id` become populated by OTEL2.
- A later migration drops the 11 `<name>_pre_otel1` tables once the swap is verified in production (not in this release); T43 (backup) and T41 (erasure) must treat them as copies of the data until then.
- T42 / T43: the migrate Helm hook or runbook must run `api migrate` with the collector at 0 replicas (README note; no chart edit here).

## Files outside "You own"
- `server/packages/core/test/migrate.int.test.ts` (one assertion block, T04). No registration lines.

## Review notes
None addressed to OTEL1.

## Review round 1 changes (I1 to I4, N1 to N4)
- I1 logs key: the frozen list now also holds every discriminating allow-listed log attribute (`error`, `success`, `duration_ms`, `cost_usd`, `input_tokens`, `output_tokens`, `cache_read_tokens`, `cache_creation_tokens`) and the OTEL2 candidates (`cost_usd_micros`, `ttft_ms`, `cache_creation_1h_tokens`, `cache_creation_5m_tokens`, `effort`, `query_source`, `speed`, `decision_source`, `decision_type`, `tool_input_size_bytes`, `tool_result_size_bytes`), which are empty today so no key changes when OTEL2 allow-lists them. The fact `RowKey`s already hash every fact column (cost, token counts, status, error, attempt), so nothing to add there.
- I2 metrics key: the frozen list now also holds `effort`, `query_source`, `start_type`, `speed`, `skill.name` (the series dimensions of the real 2.1.331 recording and the OTEL2 candidates; empty today) and the resource `service.version`; `session.id` and `user.email` are read from the data point with the `ResourceAttributes` fallback of the 1802 views. Residual risk: two series that differ only in an attribute that is not in the list (`terminal.type`, `app.version`, account attributes) and share instant, name and value collapse to one point.
- I3 no rollback loss: no drop of the old tables (1809 deleted); recovery path and delta re-copy above.
- I4 swap: per-table EXCHANGE then rename; a partial run stops loudly and loses nothing.
- N3: views keep feeding the facts after the swap (integration test) and after a ClickHouse restart (checked by hand: two points before the swap and one after a container restart gave 3 fact rows and 3 point rows under FINAL).

## Recovery of a partial swap
If `api migrate` dies inside 1808, the next run fails at the first statement of 1808 (`EXCHANGE` of a table whose `<name>_v2` no longer exists): nothing is lost, the live tables keep serving. To finish by hand: run, for every table whose `<name>_v2` still exists (`SELECT name FROM system.tables WHERE database = 'gitai' AND name LIKE '%\_v2'`), `EXCHANGE TABLES gitai.<name> AND gitai.<name>_v2;` then `RENAME TABLE gitai.<name>_v2 TO gitai.<name>_pre_otel1;`, and finally `INSERT INTO gitai._migrations (version, name, applied_at) SELECT 1808, '1808_otel_point_key_swap.sql', now64(3)`. (Tested: `partial swap (1808)` in `otel1_point_key.int.test.ts`.) To undo the whole change after the swap: `EXCHANGE TABLES gitai.<name> AND gitai.<name>_pre_otel1` per table (the old table is plain MergeTree and is current up to the swap, so run the delta in reverse first if needed).

# OTel Collector (T18)

OTLP in, Claude Code reduced to an attribute allow-list into `gitai.otel_*` (materialized views fill `fact_edit_decisions`,
`fact_cc_cost`, `fact_active_time`, `fact_cc_api_errors`), every other tool unfiltered into `otel_quarantine.*`.

Image `otel/opentelemetry-collector-contrib:0.120.0`, started with
`--config=config.yaml --config=auth-${OTEL_AUTHENTICATOR}.yaml` (compose does this). Ports: OTLP/HTTP 4318, OTLP/gRPC 4317,
health 13133 (`health_check`; the image has no shell, so compose has no healthcheck), own metrics 8888.

| File | Purpose |
|---|---|
| `config.yaml` | receivers, allow-list transforms, routing by `service.name`, ClickHouse exporters. No authenticator, no org stamp. |
| `auth-proxy.yaml` | default: `bearertokenauth` with `OTEL_PROXY_TOKEN`; copies `X-Gitai-Subject` to `gitai.auth.subject` and `X-Gitai-Org-Id` to `gitai.org_id` |
| `auth-oidc.yaml` | single org: `oidc` extension (issuer `PUBLIC_BASE_URL`, audience `gitai-otel`, claim `email`); org = `ORG_ID` |
| `auth-shared.yaml` | single org fallback: `bearertokenauth` with `OTEL_SHARED_TOKEN`; org = `ORG_ID` |
| `../../server/migrations/clickhouse/1804_*.sql`, `1811_*.sql` | the deny-by-default scrub: the claude exporters write to the Null-engine database `gitai_landing`; views copy only the allow-listed keys and fixed-format columns into `gitai.otel_*` (1811 replaces the view queries with the names of the real Claude Code 2.1.331 recording) |
| `allowlist.json` | the Claude Code allow-list (source of truth; `config.yaml` mirrors it, `tests/e2e/test_T18_allowlist.py` keeps them equal; the worker reads it for `otel_sources`) |
| `validate.sh` | runs `otelcol-contrib validate` for the three overlays in the pinned image |

Env: `OTEL_AUTHENTICATOR` (`proxy` default, `oidc`, `shared`), `OTEL_PROXY_TOKEN`, `OTEL_SHARED_TOKEN`, `ORG_ID`, `PUBLIC_BASE_URL`,
`CLICKHOUSE_TCP_ENDPOINT`, `CLICKHOUSE_USER` (compose: `gitai_collector`), `CLICKHOUSE_PASSWORD`.

Validate: `deploy/otel-collector/validate.sh` (needs Docker only).

Onboarding another tool (T47): add it to the routing table and allow-list in `config.yaml`, deploy, set `otel_sources.status =
'onboarded'` with its allow-list, enqueue `otel_quarantine_replay`.

Verified modes: see `docs/handoffs/T18.md` (what was and was not run). `oidc` mode fetches the discovery document at startup, so the api (T19)
must be healthy first and the mkcert CA trusted (`SSL_CERT_FILE`, set in compose).

## What is stored, and what is not
- **Claude Code** (`service.name = claude-code`) goes through `gitai_landing` and the scrub views (migration `1804`). Stored in `gitai.otel_*`: allow-listed attribute keys whose values are short single tokens (letters, digits and `_ . : / @ + -`, at most 128 characters; anything else is dropped), `error` classified to a token or `other`, hex-only trace ids, fixed span kind and status, numbers and times. **Not stored:** scope name, version and attributes, schema urls, metric description and unit, exemplars, log body, severity text, span name, status message, trace state, span events and links. A row needs a valid `gitai.org_id` UUID stamp. A metric name must match `claude_code.[a-z0-9_.]`. Residual: an allow-listed attribute value can carry up to 128 characters of a single token chosen by the client.
- **Other tools** go **unfiltered** to `otel_quarantine.*` (D34), prompts included, for 90 days. Bounded by the 16 MB request limit, `batch/quarantine` (10 000 per batch) and the memory limiter; discovery creates at most 100 new `pending` sources per run.
- **ClickHouse users (OTL-010, CHU1):** the collector connects as `gitai_collector`, which can only `INSERT` into `gitai_landing.*` and `otel_quarantine.*` (it cannot read quarantine or write `gitai.*`; the scrub and fact views run as their definer, migration `1810`). The worker connects as `gitai_worker` (`gitai.*` plus the role `gitai_quarantine_admin`, the only holder of access to read, replay and purge quarantine). `api migrate` creates the users from `CLICKHOUSE_COLLECTOR_PASSWORD`, `CLICKHOUSE_WORKER_PASSWORD` and `CLICKHOUSE_API_PASSWORD`. Every view added later must carry `DEFINER = CURRENT_USER SQL SECURITY DEFINER`.
- **Temporality:** only delta data points (`AggregationTemporality = 1`) feed the fact tables; a client that exports cumulative metrics contributes nothing to them (it still lands in `otel_metrics_*`).
- **Proxy mode fails closed:** a client-supplied `gitai.org_id` or `gitai.auth.subject` is deleted before the header value is written; without `X-Gitai-Org-Id` the record is dropped by the scrub (and unfiltered tools' records without a stamp stay in quarantine).
- **Re-posted data (OTEL1):** every `gitai.otel_*` table and the four Claude Code fact tables is a ReplacingMergeTree keyed on a point key computed inside ClickHouse (`PointKey`, `RowKey`; migrations `1806` to `1808`, definition in docs/handoffs/OTEL1.md). A retry, a re-batched, reordered or partly resent export is stored again until a merge and counted once by `FINAL`: **readers must use `FINAL`** (Cube, T35). The unmerged identical re-post is also dropped at insert (migration `1803`).
- **The allow-list is not content-proof against a hostile client.** Allow-listed attribute values are a client-controlled single-token channel: any value matching `^[A-Za-z0-9_.:/@+-]{0,128}$` is stored, for about 12 keys per data point. The scrub keeps the bulk of content out (free text, scope, exemplars, events and so on), it does not make a deliberately abusive client harmless.
- **Onboarding allow-lists are admin-chosen.** An allow-list that lists keys such as `prompt` or `gitai.org_id` is stored as given and nothing in T18 prevents it; the replay still only keeps single-token values, never a `gitai.*` key other than the fixed ones, and never rows without a valid org stamp. Rejecting reserved key names belongs in the onboarding validation (T47's `POST /v1/platform/otel-sources/{service_name}/onboard`), which is not a T18 file.
- **Replay and unstamped rows:** rows without a valid `gitai.org_id` stay in quarantine; they are neither copied nor purged. Service names longer than 128 characters or with whitespace or control characters never become `pending` sources.

## Real client names (OTEL2, Claude Code 2.1.331; docs/otel-recording-findings.md)
- **Allow-list names are the real ones.** Resource: `service.name`, `service.version` (the app version; there is no data-point `app.version`), `gitai.org_id`. Metrics add `effort`, `query_source`, `start_type`, `speed`. Logs add the non-content attributes of `api_request`, `tool_result` and `tool_decision` (`cost_usd_micros`, `ttft_ms`, `cache_creation_1h_tokens`, `cache_creation_5m_tokens`, `effort`, `query_source`, `speed`, `decision_source`, `decision_type`, `tool_input_size_bytes`, `tool_result_size_bytes`, `event.sequence`, `prompt.id`, `request_id`, `tool_use_id`). Traces add `span.type` (the span name is not stored), `success`, `stop_reason`. `tests/e2e/test_OTEL2_real_recording.py` checks that every listed name is in the recording or documented as unconfirmed.
- **Never allow-listed:** content (`prompt`, `prompt_text`, `response`, `user_prompt`: the literal `<REDACTED>` with the flags off, the full text with them on) and account identifiers (`organization.id`, `user.account_uuid`, `user.account_id`, `user.id`, `anthropic.*`, `terminal.type`, `plugin.name`, `plugin_id_hash`, `message.uuid`). `app.version`, `terminal.type` and `vcs.repository.url.full` left the list.
- **Housekeeping events are dropped:** processor `filter/claude_noise` (after the allow-list, before the identity transform) drops `hook_*`, `plugin_*`, `mcp_server_connection` and `managed_settings_resolved` records; the log scrub view repeats the same pattern (test: `test_OTEL2_noise_filter_in_the_collector_equals_the_scrub_view`).
- **No repository.** The recording has no repository attribute anywhere, so `repo_url` of the fact tables is always empty (migration 1812); cost, token, active-time and edit-decision facts reach a repo only through `session_id` (`note_sessions.session_key`, OTL-017).
- **Point keys:** every attribute above that can distinguish a series or a log point is already in the frozen lists of migration 1806 (test `the frozen PointKey lists` in `core/test/otel2_scrub.int.test.ts` fails if the allow-list gains one that is not). A log point stored before OTEL2 and re-sent after it now carries `event.sequence`, `prompt.id`, `request_id`, `tool_use_id` and the other new attributes, so it gets another key: a resend across that boundary can count once more (retries are seconds apart, the boundary is the deployment). The same holds for metric points: the resource attribute `service.version` is now stored and is in the metrics key. `request_id`, `tool_use_id` and `prompt.id` are vendor-correlatable ids; they are kept for the table TTL (90 days).
- `claude_code.lines_of_code.count` is stored in `otel_metrics_sum` (its name and the `type`, `model` attributes pass the scrub) but no fact view reads it: no metric in `docs/07-metrics.md` needs it.

## Migrating the OTel tables (OTEL1, migrations 1806 to 1808)
- Run `api migrate` with the collector at **0 replicas** (Helm: a pre-upgrade hook that scales it to 0, or a runbook step; T42/T43 own the chart and runbook). Rows that reach the old tables between the copy (1807) and the swap (1808) are not in the new tables.
- The old tables stay as `<name>_pre_otel1` after 1808 (recovery path; a later migration drops them). Delta re-copy after the swap, safe to repeat (the key collapses repeats): `INSERT INTO gitai.<name> SELECT * FROM gitai.<name>_pre_otel1 WHERE <time column> > (SELECT max(<time column>) FROM gitai.<name>)`.
- The migration client's request timeout is 30 s and the runner has no per-file setting: copy a very large table by hand first with the 1807 statement.
- A partial 1808 stops loudly and loses nothing; recovery steps are in docs/handoffs/OTEL1.md.

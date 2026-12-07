# T18 — OTel Collector, materialized views, quarantine, source discovery and replay

> Incorporates 09 §10 amendments: A1, A6, A8, F2, G27, G33, G34, G36, G39, G43, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M3 |
| Wave | 5 |
| Size | L |
| Depends on | T02, T05, T09 |
| Blocks | T19, T35, T40, T47, T50 |
| Implements | ORG-014 (partly: the collector stamp), OTL-001 (partly: Caddy route is T02), OTL-002, OTL-021 (partly: the `auth-proxy.yaml` overlay), OTL-003 (partly: token minting is T19), OTL-007, OTL-008, OTL-009, OTL-010, OTL-011, OTL-012, OTL-013, OTL-014 (partly: the onboarding route is T47's platform route, 09 §10 G36 item 12), OTL-015, OTL-016 (partly: template is T20), OTL-017 (partly: records the session-id evidence), IDN-003 (partly: links OTel emails) |
| Branch | `task/T18-otel-pipeline` |

**Goal:** run the OTel Collector that authenticates OTLP, stamps the org, keeps only allow-listed Claude Code attributes in `gitai.otel_*` (materialized views fill the four Claude Code fact tables), quarantines every other tool unfiltered, and provides the discovery and quarantine-replay jobs.

**Done when:** every box in "Definition of done" is ticked; in short: the collector config validates, `task test:e2e -- -k T18` exits 0, and `pnpm --filter @gitai/worker exec vitest run otel` exits 0.

## Goal
Claude Code (and any other AI tool) can send OpenTelemetry (OTLP) metrics, events (logs) and traces to `https://<host>/v1/otlp/...`. The collector authenticates the sender, stamps the org, routes by tool: **Claude Code** data is reduced to an attribute allow-list (no prompt or content attributes ever survive) and written to the main `gitai.otel_*` tables, where materialized views fill the four Claude Code fact tables; **every other tool** is written unfiltered into the admin-only `otel_quarantine` database. A discovery job lists new tools in Postgres `otel_sources`, and a replay job moves a tool's quarantined history into the main tables once an admin onboards it. OTel can't be backfilled, so this pipe must be right before the pilot starts.

## Read first
- SPECS.md §8 (OTL-001 to OTL-017), §18 PRV-014.
- 09 §1 (versions), §2 (ownership), §3.1, §3.3, §3.4 (ClickHouse ownership), §6.1–6.2 (jobs `otel_quarantine_replay`, `otel_source_discovery`), §7 (config), §8, §9
- 03 §2 "OTel Collector (contrib)", 03 §3.9 (telemetry diagram), 03 §4 (security bullet on prompts)
- 04 §1.6 (`otel_sources`), §3.4 (OTel tables, quarantine, fact projections)
- 02 D12, D13, D19, D34, D51
- 01 F7, F15

## Context
- **Claude Code telemetry** is switched on by environment variables pushed through Claude Code *managed settings* (T20 writes the template): `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER=otlp`, `OTEL_LOGS_EXPORTER=otlp`, `OTEL_EXPORTER_OTLP_PROTOCOL=http/protobuf`, `OTEL_EXPORTER_OTLP_ENDPOINT=https://<host>/v1/otlp`, `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE=delta`, `OTEL_METRICS_INCLUDE_REPOSITORY=true`. Content flags (`OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_RAW_API_BODIES`, `OTEL_LOG_TOOL_CONTENT`) are off, but **the collector must strip content even if a client turns them on** (D12).
- The OTLP/HTTP exporter appends the signal path to the endpoint: Claude Code posts to `/v1/otlp/v1/metrics`, `/v1/otlp/v1/logs`, `/v1/otlp/v1/traces`. In the default `proxy` mode Caddy (T02) sends `/v1/otlp/*` to the api, whose proxy (T19) forwards `/v1/{signal}` to `otel-collector:4318`; only in `oidc` and `shared` mode does Caddy strip the `/v1/otlp` prefix and forward to the collector directly (09 §10 G33).
- **Claude Code signals** (from the Claude Code monitoring docs; every name marked ⚠ must be confirmed against the recorded payload in step 1):
  - Metrics (sum/counter): `claude_code.session.count`, `claude_code.lines_of_code.count` (attr `type` = added|removed), `claude_code.pull_request.count`, `claude_code.commit.count`, `claude_code.cost.usage` (USD, attr `model`), `claude_code.token.usage` (attr `type` = input|output|cacheRead|cacheCreation, `model`), `claude_code.code_edit_tool.decision` (attrs `tool_name`, `decision` = accept|reject, `source`, `language`), `claude_code.active_time.total` (seconds, attr `type` = user|cli).
  - Events (OTLP logs): `user_prompt`, `tool_result`, `tool_decision`, `api_request`, `api_error`. The event name is carried in log attribute `event.name` ⚠ (it may be `api_error` or `claude_code.api_error`). `api_error` attributes: `model`, `error`, `status_code`, `duration_ms`, `attempt`.
  - Standard attributes on every data point/event: `session.id`, `app.version`, `organization.id`, `user.account_uuid`, `user.email` ⚠ (present for OAuth users), `terminal.type`. Repository attributes when `OTEL_METRICS_INCLUDE_REPOSITORY=true`: assumed `vcs.repository.url.full` ⚠.
  - Resource attribute `service.name` = `claude-code` ⚠.
- **ClickHouse exporter** (contrib 0.120.0) writes `otel_logs`, `otel_traces` and one table per metric type (`otel_metrics_sum`, `otel_metrics_gauge`, `otel_metrics_histogram`, `otel_metrics_exponential_histogram`, `otel_metrics_summary`). Key columns: metrics tables have `ResourceAttributes Map(LowCardinality(String), String)`, `ServiceName`, `MetricName`, `Attributes Map(LowCardinality(String), String)`, `TimeUnix DateTime64(9)`, `Value Float64`, `AggregationTemporality Int32` (1 = delta, 2 = cumulative); `otel_logs` has `Timestamp DateTime64(9)`, `ServiceName`, `Body String`, `ResourceAttributes`, `LogAttributes Map(LowCardinality(String), String)`. We run the exporter with `create_schema: false`; tables are created by migrations.
- **Who creates tables:** T04 creates the `gitai.otel_*` and `otel_quarantine.*` tables and the four `fact_*` tables. This task (a) verifies that T04's DDL matches the exporter's own DDL at tag v0.120.0 and fixes gaps in migration `1801`, and (b) creates the materialized views in migration `1802`.
- **Auth (D51, D62, 09 §10 F2, G33):** in the default `proxy` mode the receiver accepts only `OTEL_PROXY_TOKEN` (`bearertokenauth`), because the api's OTLP proxy (T19) has already checked the user's token; identity comes from the `X-Gitai-Subject` header and the org from `X-Gitai-Org-Id`. In `oidc` mode (one org only) the receiver uses the contrib `oidc` authenticator extension against our api as issuer (T19 serves `/.well-known/openid-configuration` and `/.well-known/jwks.json` and mints tokens). The pilot's "shared token" is a long-lived JWT with `email` = `shared` minted by T19, so in `oidc` mode one authenticator accepts both per-user and shared tokens. Env `OTEL_AUTHENTICATOR` takes exactly the values `proxy` (default, 09 §10 G33), `oidc` or `shared`. Because a collector config can't map an env value to an extension id, the authenticator lives in three small overlay files, `auth-proxy.yaml`, `auth-oidc.yaml` and `auth-shared.yaml`, and the collector is started with `--config=/etc/otelcol/config.yaml --config=/etc/otelcol/auth-${OTEL_AUTHENTICATOR}.yaml` (the collector merges config files; maps merge, lists are replaced). `shared` uses `bearertokenauth` with `OTEL_SHARED_TOKEN`; it is the fallback if the oidc path can't be made to work (step 2).
- **Identity stamping:** the collector copies the identity into data point attribute `gitai.auth.subject` (from `metadata.x-gitai-subject` in `proxy` mode, step 2c; from `auth.subject` in `oidc` mode, step 2b) and, for Claude Code data, overwrites `user.email` with it unless it is `shared`. Whether the `attributes` processor can read `auth.subject` from the oidc authenticator must be verified (step 2).
- Org (09 §10 G36 item 15): the base `config.yaml` does **not** stamp the org. The `resource/org` processor lives in the overlays: `auth-oidc.yaml` and `auth-shared.yaml` upsert `gitai.org_id` = `${env:ORG_ID}` (single org only); `auth-proxy.yaml` copies `metadata.x-gitai-org-id` into `gitai.org_id`.

**Multiple orgs (09 §10 G34, D63).** In `auth-proxy.yaml` also copy `metadata.x-gitai-org-id` to resource attribute `gitai.org_id` (instead of `${env:ORG_ID}`); `auth-oidc.yaml` and `auth-shared.yaml` keep the env value (single org only). Implements ORG-014 (partly).

**Build feedback (09 §10 G43 item 9).** The collector image has no shell or HTTP client, so compose defines no healthcheck for it; services that need it ready retry their own connection. Kubernetes probes use the `health_check` extension on port 13133 (T42).

## You own
- `deploy/otel-collector/allowlist.json`, `deploy/otel-collector/config.yaml`, `deploy/otel-collector/auth-oidc.yaml`, `deploy/otel-collector/auth-shared.yaml`, `deploy/otel-collector/auth-proxy.yaml`, `deploy/otel-collector/README.md`
- `server/migrations/clickhouse/1801_otel_tables_reconcile.sql`, `1802_otel_fact_mvs.sql`
- `server/packages/worker/src/jobs/otel_source_discovery.ts`, `server/packages/worker/src/jobs/otel_quarantine_replay.ts`, `server/packages/worker/src/otel-allowlist.ts` (the Claude Code allow-list loader, shared with the collector config by a test), and their unit tests `server/packages/worker/src/otel-allowlist.test.ts` and `server/packages/worker/src/jobs/otel_quarantine_replay.test.ts`
- `tests/fixtures/otel/` (new; recorded payloads)
- `tests/e2e/test_T18_otel.py`

## Interfaces you provide
- Collector endpoints inside compose: OTLP/HTTP `otel-collector:4318`, OTLP/gRPC `otel-collector:4317`, health `otel-collector:13133/`, own metrics `otel-collector:8888/metrics` (used by T44).
- ClickHouse: rows in `gitai.otel_*`, `otel_quarantine.*`, and the fact tables with exactly these columns (add missing ones in `1801` with `ADD COLUMN IF NOT EXISTS`):
  - `fact_edit_decisions(org_id UUID, ts DateTime64(3,'UTC'), email String, person_id Nullable(UUID), session_id String, repo_url String, tool LowCardinality(String), tool_name LowCardinality(String), decision LowCardinality(String), source LowCardinality(String), language LowCardinality(String), count UInt64)`
  - `fact_cc_cost(org_id, ts, email, person_id, session_id, repo_url, tool, model LowCardinality(String), skill String, plugin String, mcp_server String, cost_usd Float64, input_tokens UInt64, output_tokens UInt64, cache_read_tokens UInt64, cache_creation_tokens UInt64)`
  - `fact_active_time(org_id, ts, email, person_id, session_id, tool, type LowCardinality(String), seconds Float64)`
  - `fact_cc_api_errors(org_id, ts, email, session_id, tool, model, status String, error String, attempt UInt16)`
  - `person_id` is always written as NULL. Consumers (T35) resolve people at query time with `dict_person_by_email` (04 §3.4).
- Jobs `otel_source_discovery {}` and `otel_quarantine_replay {service_name}` (09 §6.2).
- `otel_sources` rows: `status` ∈ `pending|onboarded`; `allow_list` JSON shape (used by T47's platform onboarding routes and the `/o/[slug]/admin/otel` page T40 shows; 09 §10 G36 item 12):
  ```json
  {"resource": ["service.name", "..."], "metrics": ["..."], "logs": ["..."], "traces": ["..."], "keep_log_body": false}
  ```

## Interfaces you consume
- T02: compose service `otel-collector` using image `otel/opentelemetry-collector-contrib:0.120.0` and mounting `deploy/otel-collector/` at `/etc/otelcol/` (as T02 and T42 do), started with the two `--config` arguments in Context (add the `command:` line under 09 §10 A4 if T02's service lacks it); Caddy route `/v1/otlp/*` → strip prefix → `otel-collector:4318`. If T02's compose differs, adjust the mount, not T02's files; record the difference in hand-off notes.
- T19: issuer `PUBLIC_BASE_URL`, discovery document, JWKS, token claim `email`. Until T19 is merged, test with `OTEL_AUTHENTICATOR=shared`.
- T09: e2e fixtures (`wait_for`, `ch_query`, `pg_query`). T09 is in the same wave; if its `conftest.py` isn't merged when you start, write the e2e tests with `httpx` and `clickhouse-connect` directly and switch to the fixtures once it lands.
- T05: `JobHandler`, `JobCtx`, `JobOutcome` (09 §5.9, §6.1; `export const handler: JobHandler` per job file), schedule row for `otel_source_discovery` (3600 s).
- T04: ClickHouse tables; Postgres `otel_sources`.

## Steps
1. **Record a real Claude Code payload (do this first).** Run a throwaway collector with the `file` exporter:
   ```yaml
   receivers: { otlp: { protocols: { http: { endpoint: 0.0.0.0:4318 } } } }
   exporters: { file: { path: /out/claude-code.jsonl } }
   service: { pipelines: { metrics: { receivers: [otlp], exporters: [file] }, logs: { receivers: [otlp], exporters: [file] } } }
   ```
   Point a Claude Code session at it (env from §4, endpoint `http://localhost:4318`), accept one edit, reject one edit, run one prompt that triggers a tool call, and force one API error if possible (e.g. invalid model via `ANTHROPIC_MODEL`). Save the output as `tests/fixtures/otel/claude-code-session.jsonl` (one OTLP-JSON request per line). **Remove** any personal email from the fixture by replacing it with `dev1@example.com`. Then write `tests/fixtures/otel/NAMES.md` listing the actual service.name, metric names, event-name attribute, and every attribute key seen, plus the format of `session.id` and whether it equals the Claude Code transcript's session UUID (git-ai's `external_session_id`, 05 §0 F2; OTL-017). Correct every ⚠ name in this task's SQL and allow-list to match. Also save a variant with a fake `prompt` log attribute and a fake `tool_input` attribute added (`claude-code-with-content.jsonl`) and a variant with `service.name` = `codex-cli` (`codex-cli-session.jsonl`).
2. **Verify the two uncertain collector features** with a throwaway compose (collector + a static nginx serving a discovery doc and JWKS you generate with `openssl`):
   - (a) `oidc` extension accepts an RS256 JWT whose `iss` matches `issuer_url`, `aud` = `gitai-otel`, and `username_claim: email`.
   - (b) An `attributes` processor action `{key: gitai.auth.subject, from_context: auth.subject, action: upsert}` placed **before** any `batch` processor copies the token email onto data points.
   - (c) With `include_metadata: true` on the OTLP HTTP receiver, an `attributes` processor action `{key: gitai.auth.subject, from_context: metadata.x-gitai-subject, action: upsert}` placed before `batch` copies a request header `X-Gitai-Subject` onto data points (the default `proxy` mode, 09 §10 G33). Record the result for T19 (VQ2); if it fails, T19 rewrites the attribute in the api.
   - If (a) fails: `oidc` mode is unsupported; record it in hand-off notes and `deploy/otel-collector/README.md` (the default `proxy` mode is unaffected). If (c) fails, T19 rewrites `user.email` in the api instead (09 §10 G33 item 5). If (b) fails but (a) works: keep oidc (authentication only), skip the identity transform, and record it. Either way the rest of this task proceeds.
3. **Write `deploy/otel-collector/config.yaml`** exactly in this structure (fill the allow-lists from step 1):
   ```yaml
   # config.yaml (base; no authenticator here)
   extensions:
     health_check: { endpoint: 0.0.0.0:13133 }
   receivers:
     otlp:
       protocols:
         http: { endpoint: 0.0.0.0:4318 }
         grpc: { endpoint: 0.0.0.0:4317 }
   processors:
     memory_limiter: { check_interval: 1s, limit_percentage: 80, spike_limit_percentage: 20 }
     attributes/identity:
       actions: [ { key: gitai.auth.subject, from_context: auth.subject, action: upsert } ]
     # resource/org is defined in each auth overlay, not here (09 §10 G36 item 15):
     #   auth-oidc.yaml, auth-shared.yaml: { key: gitai.org_id, value: ${env:ORG_ID}, action: upsert }
     #   auth-proxy.yaml:                  { key: gitai.org_id, from_context: metadata.x-gitai-org-id, action: upsert }
     transform/claude_allowlist:
       error_mode: ignore
       metric_statements:
         - context: resource
           statements: [ 'keep_keys(attributes, ["service.name","gitai.org_id","..."])' ]
         - context: datapoint
           statements: [ 'keep_keys(attributes, ["session.id","user.email","model","type","tool_name","decision","source","language","vcs.repository.url.full","gitai.auth.subject","..."])' ]
       log_statements:
         - context: resource
           statements: [ 'keep_keys(attributes, ["service.name","gitai.org_id","..."])' ]
         - context: log
           statements:
             - 'keep_keys(attributes, ["event.name","event.timestamp","session.id","user.email","model","status_code","error","attempt","duration_ms","cost_usd","input_tokens","output_tokens","cache_read_tokens","cache_creation_tokens","tool_name","success","decision","source","gitai.auth.subject","..."])'
             - 'set(body, "")'
       trace_statements:
         - context: span
           statements: [ 'keep_keys(attributes, ["session.id","model","tool_name","gitai.auth.subject"])' ]
     transform/claude_identity:
       error_mode: ignore
       metric_statements:
         - context: datapoint
           statements: [ 'set(attributes["user.email"], attributes["gitai.auth.subject"]) where attributes["gitai.auth.subject"] != nil and attributes["gitai.auth.subject"] != "shared"' ]
       log_statements:
         - context: log
           statements: [ 'set(attributes["user.email"], attributes["gitai.auth.subject"]) where attributes["gitai.auth.subject"] != nil and attributes["gitai.auth.subject"] != "shared"' ]
     batch: { send_batch_size: 5000, timeout: 5s }
   connectors:
     routing/metrics: &route
       default_pipelines: [metrics/quarantine]
       error_mode: ignore
       table:
         - context: resource
           condition: attributes["service.name"] == "claude-code"
           pipelines: [metrics/claude_code]
     # repeat as routing/logs (pipelines logs/...) and routing/traces (traces/...)
   exporters:
     clickhouse:
       endpoint: ${env:CLICKHOUSE_TCP_ENDPOINT}   # tcp://clickhouse:9000
       database: gitai
       username: ${env:CLICKHOUSE_USER}
       password: ${env:CLICKHOUSE_PASSWORD}
       create_schema: false
       logs_table_name: otel_logs
       traces_table_name: otel_traces
       metrics_table_name: otel_metrics
       timeout: 10s
       retry_on_failure: { enabled: true, initial_interval: 5s, max_elapsed_time: 300s }
       sending_queue: { enabled: true, queue_size: 10000 }
     clickhouse/quarantine:
       # same as above, but database: otel_quarantine
   service:
     extensions: [health_check]   # replaced by the overlay
     pipelines:
       metrics/in:  { receivers: [otlp], processors: [memory_limiter, attributes/identity, resource/org], exporters: [routing/metrics] }
       metrics/claude_code: { receivers: [routing/metrics], processors: [transform/claude_allowlist, transform/claude_identity, batch], exporters: [clickhouse] }
       metrics/quarantine:  { receivers: [routing/metrics], processors: [batch], exporters: [clickhouse/quarantine] }
       # identical shape for logs/* and traces/*
     telemetry: { metrics: { address: 0.0.0.0:8888 } }
   ```
   Overlay `auth-oidc.yaml`:
   ```yaml
   extensions:
     oidc: { issuer_url: ${env:PUBLIC_BASE_URL}, audience: gitai-otel, username_claim: email }
   receivers:
     otlp:
       protocols:
         http: { auth: { authenticator: oidc } }
         grpc: { auth: { authenticator: oidc } }
   service:
     extensions: [health_check, oidc]
   ```
   Overlay `auth-proxy.yaml` (default; 09 §10 G33): `bearertokenauth/proxy: { scheme: Bearer, token: ${env:OTEL_PROXY_TOKEN} }` as the receiver authenticator for HTTP and gRPC, `include_metadata: true` on the HTTP protocol, and `processors.attributes/identity.actions: [{key: gitai.auth.subject, from_context: metadata.x-gitai-subject, action: upsert}]`. The api (T19) validates the user's token and sets the header; nobody else can reach the collector in this mode.
   Overlay `auth-shared.yaml`: the same with `bearertokenauth: { scheme: Bearer, token: ${env:OTEL_SHARED_TOKEN} }` and `authenticator: bearertokenauth`.
   Rules: `attributes/identity` must run before `batch` (batch drops request context). Confirm that `metrics_table_name` (vs a newer `metrics_tables` block) is the right key for 0.120.0 by running `otelcol-contrib validate --config`. If the routing connector at 0.120.0 does not accept `context: resource`, use the `statement: route() where resource.attributes["service.name"] == "claude-code"` form.
4. **Validate the config**: for `X` in `proxy`, `oidc` and `shared`, `docker run --rm -v $PWD/deploy/otel-collector:/c otel/opentelemetry-collector-contrib:0.120.0 validate --config=/c/config.yaml --config=/c/auth-X.yaml` with the env vars set must exit 0. Add this as `task otel:validate` only if T01's Taskfile has an include mechanism; otherwise document the command in the README.
5. **Migration `1801_otel_tables_reconcile.sql`**: compare T04's DDL for the five `gitai.otel_*` metric/log/trace tables and `otel_quarantine.*` against the exporter's DDL at tag v0.120.0 (file `exporter/clickhouseexporter/` in `open-telemetry/opentelemetry-collector-contrib`). Add any missing table (e.g. `otel_metrics_exponential_histogram`, `otel_metrics_summary`) with `CREATE TABLE IF NOT EXISTS`, using `TTL toDateTime(TimeUnix) + INTERVAL 90 DAY` (logs: `Timestamp`). Add the fact-table columns from "Interfaces you provide" with `ALTER TABLE … ADD COLUMN IF NOT EXISTS`. Never drop or rename anything T04 created.
6. **Migration `1802_otel_fact_mvs.sql`**: create four materialized views. Use this helper expression for attributes that may sit on the data point or on the resource: `if(Attributes['k'] != '', Attributes['k'], ResourceAttributes['k'])`. Example (edit names after step 1):
   ```sql
   CREATE MATERIALIZED VIEW IF NOT EXISTS gitai.mv_fact_edit_decisions TO gitai.fact_edit_decisions AS
   SELECT toUUID(ResourceAttributes['gitai.org_id']) AS org_id,
          toDateTime64(TimeUnix, 3, 'UTC') AS ts,
          lower(if(Attributes['user.email'] != '', Attributes['user.email'], ResourceAttributes['user.email'])) AS email,
          CAST(NULL, 'Nullable(UUID)') AS person_id,
          Attributes['session.id'] AS session_id,
          if(Attributes['vcs.repository.url.full'] != '', Attributes['vcs.repository.url.full'], ResourceAttributes['vcs.repository.url.full']) AS repo_url,
          'claude_code' AS tool,
          Attributes['tool_name'] AS tool_name, Attributes['decision'] AS decision,
          Attributes['source'] AS source, Attributes['language'] AS language,
          toUInt64(round(Value)) AS count
   FROM gitai.otel_metrics_sum
   WHERE ServiceName = 'claude-code' AND MetricName = 'claude_code.code_edit_tool.decision' AND AggregationTemporality = 1;
   ```
   - `mv_fact_cc_cost_usd` from `claude_code.cost.usage`: `cost_usd = Value`, token columns 0, `model = Attributes['model']`, `skill`/`plugin`/`mcp_server` = `''` unless step 1 shows real attribute names for them (then use those and note it).
   - `mv_fact_cc_tokens` from `claude_code.token.usage`: `cost_usd = 0`, `input_tokens = if(Attributes['type']='input', toUInt64(Value), 0)`, likewise `output`, `cacheRead` → `cache_read_tokens`, `cacheCreation` → `cache_creation_tokens`.
   - `mv_fact_active_time` from `claude_code.active_time.total`: `type = Attributes['type']`, `seconds = Value`.
   - `mv_fact_cc_api_errors` from `gitai.otel_logs` where `ServiceName = 'claude-code'` and the event-name attribute equals the api_error name found in step 1; `status = LogAttributes['status_code']`, `error = LogAttributes['error']`, `attempt = toUInt16OrZero(LogAttributes['attempt'])`, `ts = toDateTime64(Timestamp, 3, 'UTC')`.
   - Only delta data points (`AggregationTemporality = 1`) are summed. If step 1 shows Claude Code sends cumulative despite the env var, stop and record it; do not ship MVs that sum cumulative values.
7. **Allow-list file** `deploy/otel-collector/allowlist.json` (the JSON shape in "Interfaces you provide", one source of truth) and `server/packages/worker/src/otel-allowlist.ts` with `export function claudeCodeAllowList(): JsonValue` that parses it (`JSON.parse` of the file text, validated with a zod schema of the shape above; see TypeScript notes, question 1). The Python test below uses PyYAML for the collector config, and the TypeScript tests need no YAML package. Add `tests/e2e/test_T18_allowlist.py`, which loads `config.yaml` with PyYAML and asserts that its allow-listed keys equal those in `allowlist.json`, so the two can't drift.
8. **`otel_source_discovery` job** (`jobs/otel_source_discovery.ts`, `export const handler: JobHandler`):
   - Ensure a row `('claude-code', status 'onboarded', allow_list = claudeCodeAllowList(), person_attribute 'user.email', cost_source 'otel', first_seen_at = now, onboarded_at = now)` exists (`INSERT … ON CONFLICT DO NOTHING`; `first_seen_at` and `onboarded_at` from `ctx.stores.clock.now()`, never SQL `now()`).
   - Query ClickHouse: `SELECT ServiceName, min(t) FROM (SELECT ServiceName, toDateTime(TimeUnix) t FROM otel_quarantine.otel_metrics_sum UNION ALL … gauge … histogram … SELECT ServiceName, toDateTime(Timestamp) FROM otel_quarantine.otel_logs UNION ALL SELECT ServiceName, toDateTime(Timestamp) FROM otel_quarantine.otel_traces) GROUP BY ServiceName`.
   - For each service not in `otel_sources`, insert `(service_name, status 'pending', first_seen_at)`. Return `{ kind: "done" }`. Idempotent by construction. Postgres writes run inside `db.withPlatform` (deployment-level job); ClickHouse reads use `stores.ch` with `query_params`.
9. **`otel_quarantine_replay` job** (`jobs/otel_quarantine_replay.ts`, `export const handler: JobHandler`), payload `{service_name}` (parsed with zod; a parse failure is `{ kind: "fail" }`):
   1. Load the `otel_sources` row; if missing or `status != 'onboarded'` or `allow_list` is null → `{ kind: "fail", reason: "source not onboarded" }`.
   2. Let `tag = ctx.job.id`. For each table `t` in [`otel_metrics_sum`, `otel_metrics_gauge`, `otel_metrics_histogram`, `otel_metrics_exponential_histogram`, `otel_metrics_summary`, `otel_logs`, `otel_traces`]:
      - `DELETE FROM gitai.t WHERE ServiceName = {s} AND ResourceAttributes['gitai.replay_job'] = {tag}` (removes a partial earlier attempt of this same job; lightweight delete).
      - `INSERT INTO gitai.t SELECT <all columns>` from `otel_quarantine.t WHERE ServiceName = {s}`, replacing `ResourceAttributes` with `mapUpdate(mapFilter((k, v) -> has({resource:Array(String)}, k), ResourceAttributes), map('gitai.replay_job', {tag}))`, the signal attribute map with `mapFilter((k, v) -> has({signal_keys:Array(String)}, k), <map>)`, and for logs `Body` with `if({keep_body:UInt8}, Body, '')`. List columns explicitly (no `SELECT *`).
   3. Only after all tables succeed: `DELETE FROM otel_quarantine.t WHERE ServiceName = {s}` for each table.
   4. `UPDATE otel_sources SET replayed_at = $now` (`$now` = `ctx.stores.clock.now()`); `audit.record(tx, null, null, "otel_source.replayed", service_name, {rows_per_table})` (platform action). Return `{ kind: "done" }`.
   - Use ClickHouse query parameters (`{s:String}` style, passed as `query_params` to `@clickhouse/client`) for every value; never format strings into SQL. Table names come from the fixed list above, never from input.
   - Note: replayed rows reach the `fact_*` tables only if a materialized view exists for that tool. That mapping is added per tool later (F15); not this task.
10. **Grants (verify T04 did it):** the ClickHouse users used by Cube and the api have no grant on `otel_quarantine`. If T04 didn't create roles, add `1803_otel_quarantine_grants.sql` that creates role `gitai_quarantine_admin` with `SELECT, DELETE ON otel_quarantine.*` and leaves other roles without access; record it.

## Rules and edge cases
- No Claude Code attribute outside the allow-list may reach `gitai.*`; `Body` of Claude Code logs is always emptied.
- Unknown tools go to quarantine **unfiltered** (owner's decision, D34). Don't filter them.
- An unauthenticated request gets 401 from the collector and writes nothing.
- The collector must start even if ClickHouse is briefly down (exporter retry + queue).
- `OTEL_AUTHENTICATOR` (`proxy` default, `oidc` or `shared`), `OTEL_PROXY_TOKEN` (`proxy` mode), `ORG_ID` (`oidc` and `shared` only), `PUBLIC_BASE_URL` (`oidc`), `OTEL_SHARED_TOKEN` (`shared`), `CLICKHOUSE_TCP_ENDPOINT`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD` are the collector's env vars (09 §7 and §10 F2).
- In `oidc` mode the oidc extension fetches the discovery document at startup; in compose the collector must start after the api is healthy and must trust the mkcert CA (T02).

## Tests to write
All in `tests/e2e/test_T18_otel.py` unless noted. Write them first (step order: fixtures from step 1, then tests, then config and migrations). Post fixtures with `httpx` as OTLP-JSON (`Content-Type: application/json`) to `{base}/v1/otlp/v1/metrics` or `/v1/logs`, with `Authorization: Bearer <token>` (in the default `proxy` mode: an OTel JWT from `POST /v1/otel/token` or `mint-otel-token`; before T19 merges, run with `OTEL_AUTHENTICATOR=shared` and `OTEL_SHARED_TOKEN`). Tests that need the proxy or several orgs are marked with the mode they need and skipped in other modes (09 §10 G36 item 15).
1. `test_claude_code_metrics_land` — post `claude-code-session.jsonl`; within 30 s `SELECT count() FROM gitai.otel_metrics_sum WHERE ServiceName='claude-code'` > 0, and `fact_edit_decisions` has one `accept` and one `reject` row for the fixture session id.
2. `test_cost_and_tokens` — after test 1, `sum(cost_usd)` in `fact_cc_cost` for the session equals the sum of `claude_code.cost.usage` values in the fixture (±0.0001); `sum(input_tokens)` equals the fixture's `type=input` total.
3. `test_content_stripped` — post `claude-code-with-content.jsonl`; `SELECT count() FROM gitai.otel_logs WHERE mapContains(LogAttributes,'prompt') OR mapContains(LogAttributes,'tool_input') OR Body != ''` returns 0 for `ServiceName='claude-code'`.
4. `test_unknown_tool_quarantined` — post `codex-cli-session.jsonl`; rows exist in `otel_quarantine.otel_logs` with the original attributes (including the fake `prompt`), 0 rows with `ServiceName='codex-cli'` in `gitai.otel_logs`, 0 new fact rows.
5. `test_no_token_rejected` — post without `Authorization` → HTTP 401, no rows.
6. `test_identity_stamped` (skip with reason only if the check for the active mode failed: 2c for `proxy`, 2b for `oidc`) — token with `email=alice@example.com`, payload `user.email=bob@example.com` → stored `user.email` is `alice@example.com`; with the shared token, `bob@example.com` is kept.
7. `test_discovery_creates_pending` — run `otel_source_discovery` (enqueue and `wait_for`) → `otel_sources` has `codex-cli` `pending` and `claude-code` `onboarded`.
8. `test_replay_moves_and_filters` — set `codex-cli` to onboarded with `allow_list = {"resource":["service.name"],"logs":["event.name"],"metrics":[],"traces":[],"keep_log_body":false}`, enqueue replay, wait → `gitai.otel_logs` rows for codex-cli have only `event.name` (plus `gitai.*` keys), `otel_quarantine.otel_logs` has 0 codex-cli rows.
9. `test_replay_idempotent` — enqueue the same replay again → `Done`, row count in `gitai.otel_logs` for codex-cli unchanged.
10. vitest unit test `allowlist_matches_collector_config` (step 7; `server/packages/worker/src/otel-allowlist.test.ts`): `claudeCodeAllowList()` equals the content of `deploy/otel-collector/allowlist.json` (the config-versus-JSON comparison itself stays in the Python test).
11. vitest unit test `replay_sql_uses_parameters` (`server/packages/worker/src/jobs/otel_quarantine_replay.test.ts`) — the generated SQL strings contain no service-name literal.
12. `test_quarantine_not_readable_by_reader_role` — create a temporary ClickHouse user granted only `gitai_reader`; `SELECT 1 FROM otel_quarantine.otel_logs LIMIT 1` as that user fails with an access-denied error (OTL-010); `SELECT 1 FROM gitai.otel_logs LIMIT 1` succeeds.
13. `test_otel_ttl_90_days` — `SHOW CREATE TABLE` for every `gitai.otel_*` and `otel_quarantine.*` table contains `INTERVAL 90 DAY` (OTL-011).
14. `test_org_stamped` — every fact row written by test 1 has `org_id` = the default org (OTL-007).
14a. `test_org_from_proxy_header` (ORG-014, `proxy` mode) — post with the proxy token and `X-Gitai-Org-Id: <second org>` directly to the collector from the e2e runner → rows carry that org.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass (test 6 may be skipped only with the reason recorded in step 2).
- [ ] For `X` in `proxy`, `oidc` and `shared`: `otelcol-contrib validate --config=deploy/otel-collector/config.yaml --config=deploy/otel-collector/auth-X.yaml` exits 0 (command in README).
- [ ] `task stack:up` shows `otel-collector` healthy (`curl -fsS http://localhost:13133/` inside the network).
- [ ] `tests/fixtures/otel/claude-code-session.jsonl`, `claude-code-with-content.jsonl`, `codex-cli-session.jsonl`, `NAMES.md` committed, with no real personal data.
- [ ] Every ⚠ name in this file is confirmed or corrected in code, and `NAMES.md` records the evidence.
- [ ] `api migrate` applies `1801`–`1802` (and `1803` if needed) cleanly on an empty database and again (no-op) on a migrated one.
- [ ] `task test:e2e -- -k T18` exits 0.
- [ ] `pnpm --filter @gitai/worker exec vitest run otel` exits 0, including the two unit tests.
- [ ] Idempotency: a test proves `otel_source_discovery` and `otel_quarantine_replay` run twice change nothing the second time (tests 7 and 9, plus a unit-level check of discovery with a fake ClickHouse).
- [ ] Hand-off notes state: the results of checks 2a–2c and which modes work (`proxy`, `oidc`, `shared`), whether identity stamping works, the actual Claude Code service name and event-name attribute, and the `session.id` finding.
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`).
- [ ] Hand-off notes filled in; the PR description lists the Implements IDs, and its Evidence block is the real, unedited output of the Definition-of-done commands above, run on a committed tree (never retyped or summarised).

## Out of scope
- Minting tokens, JWKS, discovery document (T19). Managed-settings template (T20). Onboarding routes (T47, `POST /v1/platform/otel-sources/{service_name}/onboard`) and the admin page (T40). Cube models over the fact tables (T35). Fact mappings for tools other than Claude Code (Phase 2). Collector deployment on AKS (T42). Traces dashboards.

## Hand-off notes
- For T19: the collector expects `iss` = `PUBLIC_BASE_URL`, `aud` = `gitai-otel`, the user's email in claim `email`, RS256, and a discovery document at `{PUBLIC_BASE_URL}/.well-known/openid-configuration` with `jwks_uri`. The pilot shared token must be a JWT with `email` = `shared`.
- For T02 and T42: the collector needs `OTEL_AUTHENTICATOR`, `OTEL_PROXY_TOKEN` (`proxy` mode), `CLICKHOUSE_TCP_ENDPOINT`, a `depends_on: api (healthy)` (compose; needed in `oidc` mode), the mkcert CA in its trust store, network resolution of the public host name to Caddy, the whole `deploy/otel-collector/` directory mounted, and the command `--config=…/config.yaml --config=…/auth-${OTEL_AUTHENTICATOR}.yaml`.
- For the integrator (I2): copy the `session.id` finding from `NAMES.md` into 02 (09 §10 F5).
- For T35: fact tables carry `person_id = NULL`; join `email` through `dict_person_by_email`. Filter `tool = 'claude_code'` for Claude Code views.
- For T47 (platform onboarding, 09 §10 G36 item 12): onboarding = edit `config.yaml` routing table and allow-list, deploy, set `otel_sources.status = 'onboarded'` with the allow-list, then enqueue `otel_quarantine_replay`.
- For T44: collector self-metrics on `:8888` (`otelcol_receiver_accepted_*`, `otelcol_exporter_send_failed_*`).

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
This task is mostly YAML, SQL and Python; only the two job handlers and the allow-list loader are TypeScript. Everything else is unchanged from the Rust-era file.
1. **Where `allowlist.json` is read from at runtime.** Rust embedded it with `include_str!`. In Node the file lives outside the package (`deploy/otel-collector/`), so a TypeScript import would cross the project `rootDir`. Why it matters: the worker image must contain the file or `otel_source_discovery` cannot seed the `claude-code` row. Suggested default: the worker reads it with `node:fs/promises` from `deploy/otel-collector/allowlist.json` resolved relative to the repo root (or the image's app root), and T02 copies `deploy/otel-collector/allowlist.json` into the image, as 09 §10 F3 does for `deploy/client-config/releases/`. Record it in the hand-off for T02.
2. **Job registration.** Both handlers are already registered by T05's stubs in `worker/src/jobs/index.ts`; this task only replaces the stub files (no registration line needed).
- **Audit 2026-12-02: item 1 is RESOLVED.** 09 §7 adds `OTEL_ALLOWLIST_PATH` (default `/app/deploy/otel-collector/allowlist.json`); read the allow-list from it and T02 copies the file there.

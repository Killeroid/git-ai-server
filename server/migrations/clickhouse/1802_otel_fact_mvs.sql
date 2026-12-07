-- T18: materialized views that fill the four Claude Code fact tables from gitai.otel_* (04 section 3.4, 09 section 3.4).
-- Metric names and attribute keys are those in tests/fixtures/otel/NAMES.md (docs/questions/T18-q1.md: not yet confirmed
-- against a live capture). Only delta data points (AggregationTemporality = 1) are summed. person_id is always NULL (T35 joins
-- dict_person_by_email). Rows without a valid org stamp (a UUID) are skipped, never written with a made-up org.
-- An attribute may sit on the data point or on the resource, so each read is if(Attributes[k] != '', Attributes[k], ResourceAttributes[k]).
CREATE MATERIALIZED VIEW IF NOT EXISTS {{CH_DB}}.mv_fact_edit_decisions TO {{CH_DB}}.fact_edit_decisions AS
SELECT
  assumeNotNull(toUUIDOrNull(ResourceAttributes['gitai.org_id'])) AS org_id,
  toDateTime64(TimeUnix, 3, 'UTC') AS ts,
  lower(if(Attributes['user.email'] != '', Attributes['user.email'], ResourceAttributes['user.email'])) AS email,
  CAST(NULL, 'Nullable(UUID)') AS person_id,
  if(Attributes['session.id'] != '', Attributes['session.id'], ResourceAttributes['session.id']) AS session_id,
  if(Attributes['vcs.repository.url.full'] != '', Attributes['vcs.repository.url.full'], ResourceAttributes['vcs.repository.url.full']) AS repo_url,
  'claude_code' AS tool,
  Attributes['tool_name'] AS tool_name,
  Attributes['decision'] AS decision,
  Attributes['source'] AS source,
  Attributes['language'] AS language,
  toUInt64(round(Value)) AS count
FROM {{CH_DB}}.otel_metrics_sum
WHERE ServiceName = 'claude-code' AND MetricName = 'claude_code.code_edit_tool.decision' AND AggregationTemporality = 1 AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;

CREATE MATERIALIZED VIEW IF NOT EXISTS {{CH_DB}}.mv_fact_cc_cost_usd TO {{CH_DB}}.fact_cc_cost AS
SELECT
  assumeNotNull(toUUIDOrNull(ResourceAttributes['gitai.org_id'])) AS org_id,
  toDateTime64(TimeUnix, 3, 'UTC') AS ts,
  lower(if(Attributes['user.email'] != '', Attributes['user.email'], ResourceAttributes['user.email'])) AS email,
  CAST(NULL, 'Nullable(UUID)') AS person_id,
  if(Attributes['session.id'] != '', Attributes['session.id'], ResourceAttributes['session.id']) AS session_id,
  if(Attributes['vcs.repository.url.full'] != '', Attributes['vcs.repository.url.full'], ResourceAttributes['vcs.repository.url.full']) AS repo_url,
  'claude_code' AS tool,
  Attributes['model'] AS model,
  '' AS skill,
  '' AS plugin,
  '' AS mcp_server,
  Value AS cost_usd,
  toUInt64(0) AS input_tokens,
  toUInt64(0) AS output_tokens,
  toUInt64(0) AS cache_read_tokens,
  toUInt64(0) AS cache_creation_tokens
FROM {{CH_DB}}.otel_metrics_sum
WHERE ServiceName = 'claude-code' AND MetricName = 'claude_code.cost.usage' AND AggregationTemporality = 1 AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;

CREATE MATERIALIZED VIEW IF NOT EXISTS {{CH_DB}}.mv_fact_cc_tokens TO {{CH_DB}}.fact_cc_cost AS
SELECT
  assumeNotNull(toUUIDOrNull(ResourceAttributes['gitai.org_id'])) AS org_id,
  toDateTime64(TimeUnix, 3, 'UTC') AS ts,
  lower(if(Attributes['user.email'] != '', Attributes['user.email'], ResourceAttributes['user.email'])) AS email,
  CAST(NULL, 'Nullable(UUID)') AS person_id,
  if(Attributes['session.id'] != '', Attributes['session.id'], ResourceAttributes['session.id']) AS session_id,
  if(Attributes['vcs.repository.url.full'] != '', Attributes['vcs.repository.url.full'], ResourceAttributes['vcs.repository.url.full']) AS repo_url,
  'claude_code' AS tool,
  Attributes['model'] AS model,
  '' AS skill,
  '' AS plugin,
  '' AS mcp_server,
  toFloat64(0) AS cost_usd,
  if(Attributes['type'] = 'input', toUInt64(round(Value)), toUInt64(0)) AS input_tokens,
  if(Attributes['type'] = 'output', toUInt64(round(Value)), toUInt64(0)) AS output_tokens,
  if(Attributes['type'] = 'cacheRead', toUInt64(round(Value)), toUInt64(0)) AS cache_read_tokens,
  if(Attributes['type'] = 'cacheCreation', toUInt64(round(Value)), toUInt64(0)) AS cache_creation_tokens
FROM {{CH_DB}}.otel_metrics_sum
WHERE ServiceName = 'claude-code' AND MetricName = 'claude_code.token.usage' AND AggregationTemporality = 1 AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;

CREATE MATERIALIZED VIEW IF NOT EXISTS {{CH_DB}}.mv_fact_active_time TO {{CH_DB}}.fact_active_time AS
SELECT
  assumeNotNull(toUUIDOrNull(ResourceAttributes['gitai.org_id'])) AS org_id,
  toDateTime64(TimeUnix, 3, 'UTC') AS ts,
  lower(if(Attributes['user.email'] != '', Attributes['user.email'], ResourceAttributes['user.email'])) AS email,
  CAST(NULL, 'Nullable(UUID)') AS person_id,
  if(Attributes['session.id'] != '', Attributes['session.id'], ResourceAttributes['session.id']) AS session_id,
  'claude_code' AS tool,
  Attributes['type'] AS type,
  Value AS seconds
FROM {{CH_DB}}.otel_metrics_sum
WHERE ServiceName = 'claude-code' AND MetricName = 'claude_code.active_time.total' AND AggregationTemporality = 1 AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;

-- The event name sits in log attribute event.name; the monitoring docs show it with or without the claude_code. prefix, so both match.
CREATE MATERIALIZED VIEW IF NOT EXISTS {{CH_DB}}.mv_fact_cc_api_errors TO {{CH_DB}}.fact_cc_api_errors AS
SELECT
  assumeNotNull(toUUIDOrNull(ResourceAttributes['gitai.org_id'])) AS org_id,
  toDateTime64(Timestamp, 3, 'UTC') AS ts,
  lower(LogAttributes['user.email']) AS email,
  LogAttributes['session.id'] AS session_id,
  'claude_code' AS tool,
  LogAttributes['model'] AS model,
  LogAttributes['status_code'] AS status,
  LogAttributes['error'] AS error,
  toUInt16OrZero(LogAttributes['attempt']) AS attempt
FROM {{CH_DB}}.otel_logs
WHERE ServiceName = 'claude-code' AND LogAttributes['event.name'] IN ('api_error', 'claude_code.api_error') AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;

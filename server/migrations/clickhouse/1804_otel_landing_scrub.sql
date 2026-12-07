-- T18 landing and scrub. The collector writes Claude Code data to {{CH_DB}}_landing (Null engine: nothing is stored there);
-- the views below copy it into {{CH_DB}}.otel_* with a deny-by-default column list. A column that is not selected is not stored:
-- scope name, version and attributes, schema urls, metric description and unit, exemplars, severity text, log body, span name,
-- status message, trace state, span events and links. Attribute maps keep only the keys of deploy/otel-collector/allowlist.json
-- (tests/e2e/test_T18_allowlist.py keeps the lists below equal to it), values must be short single tokens, `error` is classified,
-- ids must be hex, and a row needs a valid gitai.org_id stamp.
CREATE DATABASE IF NOT EXISTS {{CH_DB}}_landing;
CREATE TABLE IF NOT EXISTS {{CH_DB}}_landing.otel_metrics_sum AS {{CH_DB}}.otel_metrics_sum ENGINE = Null;
CREATE TABLE IF NOT EXISTS {{CH_DB}}_landing.otel_metrics_gauge AS {{CH_DB}}.otel_metrics_gauge ENGINE = Null;
CREATE TABLE IF NOT EXISTS {{CH_DB}}_landing.otel_metrics_histogram AS {{CH_DB}}.otel_metrics_histogram ENGINE = Null;
CREATE TABLE IF NOT EXISTS {{CH_DB}}_landing.otel_metrics_exponential_histogram AS {{CH_DB}}.otel_metrics_exponential_histogram ENGINE = Null;
CREATE TABLE IF NOT EXISTS {{CH_DB}}_landing.otel_metrics_summary AS {{CH_DB}}.otel_metrics_summary ENGINE = Null;
CREATE TABLE IF NOT EXISTS {{CH_DB}}_landing.otel_logs AS {{CH_DB}}.otel_logs ENGINE = Null;
CREATE TABLE IF NOT EXISTS {{CH_DB}}_landing.otel_traces AS {{CH_DB}}.otel_traces ENGINE = Null;
CREATE MATERIALIZED VIEW IF NOT EXISTS {{CH_DB}}_landing.mv_scrub_otel_metrics_sum TO {{CH_DB}}.otel_metrics_sum AS
SELECT mapFilter((k, v) -> has(['service.name', 'gitai.org_id'], k) AND match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$'), ResourceAttributes) AS ResourceAttributes,
  ServiceName,
  MetricName,
  mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), mapFilter((k, v) -> has(['session.id', 'user.email', 'app.version', 'terminal.type', 'model', 'type', 'tool_name', 'decision', 'source', 'language', 'vcs.repository.url.full', 'gitai.auth.subject'], k) AND (k = 'error' OR match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$')), Attributes)) AS Attributes,
  StartTimeUnix,
  TimeUnix,
  Value,
  Flags,
  AggregationTemporality,
  IsMonotonic
FROM {{CH_DB}}_landing.otel_metrics_sum
WHERE ServiceName = 'claude-code' AND match(MetricName, '^claude_code[.][a-z0-9_.]{1,64}$') AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;
CREATE MATERIALIZED VIEW IF NOT EXISTS {{CH_DB}}_landing.mv_scrub_otel_metrics_gauge TO {{CH_DB}}.otel_metrics_gauge AS
SELECT mapFilter((k, v) -> has(['service.name', 'gitai.org_id'], k) AND match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$'), ResourceAttributes) AS ResourceAttributes,
  ServiceName,
  MetricName,
  mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), mapFilter((k, v) -> has(['session.id', 'user.email', 'app.version', 'terminal.type', 'model', 'type', 'tool_name', 'decision', 'source', 'language', 'vcs.repository.url.full', 'gitai.auth.subject'], k) AND (k = 'error' OR match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$')), Attributes)) AS Attributes,
  StartTimeUnix,
  TimeUnix,
  Value,
  Flags
FROM {{CH_DB}}_landing.otel_metrics_gauge
WHERE ServiceName = 'claude-code' AND match(MetricName, '^claude_code[.][a-z0-9_.]{1,64}$') AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;
CREATE MATERIALIZED VIEW IF NOT EXISTS {{CH_DB}}_landing.mv_scrub_otel_metrics_histogram TO {{CH_DB}}.otel_metrics_histogram AS
SELECT mapFilter((k, v) -> has(['service.name', 'gitai.org_id'], k) AND match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$'), ResourceAttributes) AS ResourceAttributes,
  ServiceName,
  MetricName,
  mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), mapFilter((k, v) -> has(['session.id', 'user.email', 'app.version', 'terminal.type', 'model', 'type', 'tool_name', 'decision', 'source', 'language', 'vcs.repository.url.full', 'gitai.auth.subject'], k) AND (k = 'error' OR match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$')), Attributes)) AS Attributes,
  StartTimeUnix,
  TimeUnix,
  Count,
  Sum,
  BucketCounts,
  ExplicitBounds,
  Flags,
  Min,
  Max,
  AggregationTemporality
FROM {{CH_DB}}_landing.otel_metrics_histogram
WHERE ServiceName = 'claude-code' AND match(MetricName, '^claude_code[.][a-z0-9_.]{1,64}$') AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;
CREATE MATERIALIZED VIEW IF NOT EXISTS {{CH_DB}}_landing.mv_scrub_otel_metrics_exponential_histogram TO {{CH_DB}}.otel_metrics_exponential_histogram AS
SELECT mapFilter((k, v) -> has(['service.name', 'gitai.org_id'], k) AND match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$'), ResourceAttributes) AS ResourceAttributes,
  ServiceName,
  MetricName,
  mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), mapFilter((k, v) -> has(['session.id', 'user.email', 'app.version', 'terminal.type', 'model', 'type', 'tool_name', 'decision', 'source', 'language', 'vcs.repository.url.full', 'gitai.auth.subject'], k) AND (k = 'error' OR match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$')), Attributes)) AS Attributes,
  StartTimeUnix,
  TimeUnix,
  Count,
  Sum,
  Scale,
  ZeroCount,
  PositiveOffset,
  PositiveBucketCounts,
  NegativeOffset,
  NegativeBucketCounts,
  Flags,
  Min,
  Max,
  AggregationTemporality
FROM {{CH_DB}}_landing.otel_metrics_exponential_histogram
WHERE ServiceName = 'claude-code' AND match(MetricName, '^claude_code[.][a-z0-9_.]{1,64}$') AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;
CREATE MATERIALIZED VIEW IF NOT EXISTS {{CH_DB}}_landing.mv_scrub_otel_metrics_summary TO {{CH_DB}}.otel_metrics_summary AS
SELECT mapFilter((k, v) -> has(['service.name', 'gitai.org_id'], k) AND match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$'), ResourceAttributes) AS ResourceAttributes,
  ServiceName,
  MetricName,
  mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), mapFilter((k, v) -> has(['session.id', 'user.email', 'app.version', 'terminal.type', 'model', 'type', 'tool_name', 'decision', 'source', 'language', 'vcs.repository.url.full', 'gitai.auth.subject'], k) AND (k = 'error' OR match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$')), Attributes)) AS Attributes,
  StartTimeUnix,
  TimeUnix,
  Count,
  Sum,
  `ValueAtQuantiles.Quantile`,
  `ValueAtQuantiles.Value`,
  Flags
FROM {{CH_DB}}_landing.otel_metrics_summary
WHERE ServiceName = 'claude-code' AND match(MetricName, '^claude_code[.][a-z0-9_.]{1,64}$') AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;
CREATE MATERIALIZED VIEW IF NOT EXISTS {{CH_DB}}_landing.mv_scrub_otel_logs TO {{CH_DB}}.otel_logs AS
SELECT Timestamp,
  if(match(TraceId, '^[0-9a-f]{0,32}$'), TraceId, '') AS TraceId,
  if(match(SpanId, '^[0-9a-f]{0,32}$'), SpanId, '') AS SpanId,
  TraceFlags,
  SeverityNumber,
  ServiceName,
  mapFilter((k, v) -> has(['service.name', 'gitai.org_id'], k) AND match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$'), ResourceAttributes) AS ResourceAttributes,
  mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), mapFilter((k, v) -> has(['event.name', 'event.timestamp', 'session.id', 'user.email', 'app.version', 'terminal.type', 'model', 'status_code', 'error', 'attempt', 'duration_ms', 'cost_usd', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens', 'tool_name', 'success', 'decision', 'source', 'gitai.auth.subject'], k) AND (k = 'error' OR match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$')), LogAttributes)) AS LogAttributes
FROM {{CH_DB}}_landing.otel_logs
WHERE ServiceName = 'claude-code' AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;
CREATE MATERIALIZED VIEW IF NOT EXISTS {{CH_DB}}_landing.mv_scrub_otel_traces TO {{CH_DB}}.otel_traces AS
SELECT Timestamp,
  if(match(TraceId, '^[0-9a-f]{0,32}$'), TraceId, '') AS TraceId,
  if(match(SpanId, '^[0-9a-f]{0,32}$'), SpanId, '') AS SpanId,
  if(match(ParentSpanId, '^[0-9a-f]{0,32}$'), ParentSpanId, '') AS ParentSpanId,
  if(has(['Unspecified', 'Internal', 'Server', 'Client', 'Producer', 'Consumer'], SpanKind), SpanKind, '') AS SpanKind,
  ServiceName,
  mapFilter((k, v) -> has(['service.name', 'gitai.org_id'], k) AND match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$'), ResourceAttributes) AS ResourceAttributes,
  mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), mapFilter((k, v) -> has(['session.id', 'model', 'tool_name', 'gitai.auth.subject'], k) AND (k = 'error' OR match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$')), SpanAttributes)) AS SpanAttributes,
  Duration,
  if(has(['Unset', 'Ok', 'Error'], StatusCode), StatusCode, '') AS StatusCode
FROM {{CH_DB}}_landing.otel_traces
WHERE ServiceName = 'claude-code' AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;

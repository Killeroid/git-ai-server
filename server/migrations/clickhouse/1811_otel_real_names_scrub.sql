-- OTEL2: the scrub views follow the real Claude Code 2.1.331 recording (docs/otel-recording-findings.md). 1804 is merged and not edited:
-- ALTER ... MODIFY QUERY replaces each view's SELECT in place (ClickHouse keeps the target table and the definer; the definer is
-- stated again so a re-run proves it). Changes against 1804, all matching deploy/otel-collector/allowlist.json
-- (tests/e2e/test_T18_allowlist.py and test_OTEL2_real_recording.py keep the lists equal):
--  - resource attributes: service.version is kept (the app version; the data-point app.version never existed);
--  - metric attributes: effort, query_source, start_type, speed are kept; app.version, terminal.type and vcs.repository.url.full are
--    gone (the recording has no repository attribute anywhere);
--  - log attributes: the non-content attributes of api_request, tool_result and tool_decision (cost_usd_micros, ttft_ms, cache
--    creation 1h/5m tokens, effort, query_source, speed, decision_source, decision_type, tool sizes) and the event keys
--    event.sequence, prompt.id, request_id, tool_use_id (already in the frozen PointKey list of 1806, so no key changes for
--    points stored before);
--  - trace attributes: span.type (the span name is not stored), success, stop_reason; user_prompt stays dropped;
--  - the log view skips the housekeeping events hook_*, plugin_*, mcp_server_connection and managed_settings_resolved (the collector
--    drops them first, config.yaml filter/claude_noise; this is the same pattern as defence in depth).
-- Content attributes (prompt, prompt_text, response, user_prompt: the literal <REDACTED> with the flags off, the full text with
-- them on) and account identifiers (organization.id, user.account_uuid, user.account_id, user.id, anthropic.*, terminal.type,
-- plugin.name) are not on any list, so they never reach gitai.*.
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_sum MODIFY QUERY
SELECT mapFilter((k, v) -> has(['service.name', 'service.version', 'gitai.org_id'], k) AND match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$'), ResourceAttributes) AS ResourceAttributes,
  ServiceName,
  MetricName,
  mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), mapFilter((k, v) -> has(['session.id', 'user.email', 'model', 'type', 'tool_name', 'decision', 'source', 'language', 'effort', 'query_source', 'start_type', 'speed', 'gitai.auth.subject'], k) AND (k = 'error' OR match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$')), Attributes)) AS Attributes,
  StartTimeUnix,
  TimeUnix,
  Value,
  Flags,
  AggregationTemporality,
  IsMonotonic
FROM {{CH_DB}}_landing.otel_metrics_sum
WHERE ServiceName = 'claude-code' AND match(MetricName, '^claude_code[.][a-z0-9_.]{1,64}$') AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_sum MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_gauge MODIFY QUERY
SELECT mapFilter((k, v) -> has(['service.name', 'service.version', 'gitai.org_id'], k) AND match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$'), ResourceAttributes) AS ResourceAttributes,
  ServiceName,
  MetricName,
  mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), mapFilter((k, v) -> has(['session.id', 'user.email', 'model', 'type', 'tool_name', 'decision', 'source', 'language', 'effort', 'query_source', 'start_type', 'speed', 'gitai.auth.subject'], k) AND (k = 'error' OR match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$')), Attributes)) AS Attributes,
  StartTimeUnix,
  TimeUnix,
  Value,
  Flags
FROM {{CH_DB}}_landing.otel_metrics_gauge
WHERE ServiceName = 'claude-code' AND match(MetricName, '^claude_code[.][a-z0-9_.]{1,64}$') AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_gauge MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_histogram MODIFY QUERY
SELECT mapFilter((k, v) -> has(['service.name', 'service.version', 'gitai.org_id'], k) AND match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$'), ResourceAttributes) AS ResourceAttributes,
  ServiceName,
  MetricName,
  mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), mapFilter((k, v) -> has(['session.id', 'user.email', 'model', 'type', 'tool_name', 'decision', 'source', 'language', 'effort', 'query_source', 'start_type', 'speed', 'gitai.auth.subject'], k) AND (k = 'error' OR match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$')), Attributes)) AS Attributes,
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
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_histogram MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_exponential_histogram MODIFY QUERY
SELECT mapFilter((k, v) -> has(['service.name', 'service.version', 'gitai.org_id'], k) AND match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$'), ResourceAttributes) AS ResourceAttributes,
  ServiceName,
  MetricName,
  mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), mapFilter((k, v) -> has(['session.id', 'user.email', 'model', 'type', 'tool_name', 'decision', 'source', 'language', 'effort', 'query_source', 'start_type', 'speed', 'gitai.auth.subject'], k) AND (k = 'error' OR match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$')), Attributes)) AS Attributes,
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
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_exponential_histogram MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_summary MODIFY QUERY
SELECT mapFilter((k, v) -> has(['service.name', 'service.version', 'gitai.org_id'], k) AND match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$'), ResourceAttributes) AS ResourceAttributes,
  ServiceName,
  MetricName,
  mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), mapFilter((k, v) -> has(['session.id', 'user.email', 'model', 'type', 'tool_name', 'decision', 'source', 'language', 'effort', 'query_source', 'start_type', 'speed', 'gitai.auth.subject'], k) AND (k = 'error' OR match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$')), Attributes)) AS Attributes,
  StartTimeUnix,
  TimeUnix,
  Count,
  Sum,
  `ValueAtQuantiles.Quantile`,
  `ValueAtQuantiles.Value`,
  Flags
FROM {{CH_DB}}_landing.otel_metrics_summary
WHERE ServiceName = 'claude-code' AND match(MetricName, '^claude_code[.][a-z0-9_.]{1,64}$') AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_summary MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_logs MODIFY QUERY
SELECT Timestamp,
  if(match(TraceId, '^[0-9a-f]{0,32}$'), TraceId, '') AS TraceId,
  if(match(SpanId, '^[0-9a-f]{0,32}$'), SpanId, '') AS SpanId,
  TraceFlags,
  SeverityNumber,
  ServiceName,
  mapFilter((k, v) -> has(['service.name', 'service.version', 'gitai.org_id'], k) AND match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$'), ResourceAttributes) AS ResourceAttributes,
  mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), mapFilter((k, v) -> has(['event.name', 'event.timestamp', 'event.sequence', 'session.id', 'prompt.id', 'request_id', 'tool_use_id', 'user.email', 'model', 'status_code', 'error', 'attempt', 'duration_ms', 'cost_usd', 'cost_usd_micros', 'input_tokens', 'output_tokens', 'cache_read_tokens', 'cache_creation_tokens', 'cache_creation_1h_tokens', 'cache_creation_5m_tokens', 'ttft_ms', 'effort', 'query_source', 'speed', 'tool_name', 'success', 'decision', 'source', 'decision_source', 'decision_type', 'tool_input_size_bytes', 'tool_result_size_bytes', 'gitai.auth.subject'], k) AND (k = 'error' OR match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$')), LogAttributes)) AS LogAttributes
FROM {{CH_DB}}_landing.otel_logs
WHERE ServiceName = 'claude-code' AND NOT match(LogAttributes['event.name'], '^(claude_code[.])?(hook_[a-z_]+|plugin_[a-z_]+|mcp_server_connection|managed_settings_resolved)$') AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_logs MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_traces MODIFY QUERY
SELECT Timestamp,
  if(match(TraceId, '^[0-9a-f]{0,32}$'), TraceId, '') AS TraceId,
  if(match(SpanId, '^[0-9a-f]{0,32}$'), SpanId, '') AS SpanId,
  if(match(ParentSpanId, '^[0-9a-f]{0,32}$'), ParentSpanId, '') AS ParentSpanId,
  if(has(['Unspecified', 'Internal', 'Server', 'Client', 'Producer', 'Consumer'], SpanKind), SpanKind, '') AS SpanKind,
  ServiceName,
  mapFilter((k, v) -> has(['service.name', 'service.version', 'gitai.org_id'], k) AND match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$'), ResourceAttributes) AS ResourceAttributes,
  mapApply((k, v) -> (k, if(k = 'error', if(match(v, '^[a-z0-9_]{1,64}$'), v, 'other'), v)), mapFilter((k, v) -> has(['session.id', 'span.type', 'model', 'tool_name', 'success', 'stop_reason', 'gitai.auth.subject'], k) AND (k = 'error' OR match(v, '^[A-Za-z0-9_.:/@+-]{0,128}$')), SpanAttributes)) AS SpanAttributes,
  Duration,
  if(has(['Unset', 'Ok', 'Error'], StatusCode), StatusCode, '') AS StatusCode
FROM {{CH_DB}}_landing.otel_traces
WHERE ServiceName = 'claude-code' AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_traces MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;

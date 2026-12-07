-- OTEL2: the fact views no longer fall back to a repository attribute. The real Claude Code 2.1.331 recording has no
-- vcs.repository.url.full on any metric, event or span (docs/otel-recording-findings.md, difference 1), and the attribute is no longer
-- allow-listed (migration 1811), so repo_url is always '' from now on (the column stays: a column is never dropped). Cost, token and
-- edit-decision facts reach a repo only through session_id (note_sessions.session_key, OTL-017). 1802 is merged and not edited;
-- MODIFY QUERY keeps the target table and the definer (restated). mv_fact_active_time and mv_fact_cc_api_errors never read a repo.
ALTER TABLE {{CH_DB}}.mv_fact_edit_decisions MODIFY QUERY
SELECT
  assumeNotNull(toUUIDOrNull(ResourceAttributes['gitai.org_id'])) AS org_id,
  toDateTime64(TimeUnix, 3, 'UTC') AS ts,
  lower(if(Attributes['user.email'] != '', Attributes['user.email'], ResourceAttributes['user.email'])) AS email,
  CAST(NULL, 'Nullable(UUID)') AS person_id,
  if(Attributes['session.id'] != '', Attributes['session.id'], ResourceAttributes['session.id']) AS session_id,
  '' AS repo_url,
  'claude_code' AS tool,
  Attributes['tool_name'] AS tool_name,
  Attributes['decision'] AS decision,
  Attributes['source'] AS source,
  Attributes['language'] AS language,
  toUInt64(round(Value)) AS count
FROM {{CH_DB}}.otel_metrics_sum
WHERE ServiceName = 'claude-code' AND MetricName = 'claude_code.code_edit_tool.decision' AND AggregationTemporality = 1 AND toUUIDOrNull(ResourceAttributes['gitai.org_id']) IS NOT NULL;
ALTER TABLE {{CH_DB}}.mv_fact_edit_decisions MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}.mv_fact_cc_cost_usd MODIFY QUERY
SELECT
  assumeNotNull(toUUIDOrNull(ResourceAttributes['gitai.org_id'])) AS org_id,
  toDateTime64(TimeUnix, 3, 'UTC') AS ts,
  lower(if(Attributes['user.email'] != '', Attributes['user.email'], ResourceAttributes['user.email'])) AS email,
  CAST(NULL, 'Nullable(UUID)') AS person_id,
  if(Attributes['session.id'] != '', Attributes['session.id'], ResourceAttributes['session.id']) AS session_id,
  '' AS repo_url,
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
ALTER TABLE {{CH_DB}}.mv_fact_cc_cost_usd MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}.mv_fact_cc_tokens MODIFY QUERY
SELECT
  assumeNotNull(toUUIDOrNull(ResourceAttributes['gitai.org_id'])) AS org_id,
  toDateTime64(TimeUnix, 3, 'UTC') AS ts,
  lower(if(Attributes['user.email'] != '', Attributes['user.email'], ResourceAttributes['user.email'])) AS email,
  CAST(NULL, 'Nullable(UUID)') AS person_id,
  if(Attributes['session.id'] != '', Attributes['session.id'], ResourceAttributes['session.id']) AS session_id,
  '' AS repo_url,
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
ALTER TABLE {{CH_DB}}.mv_fact_cc_tokens MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;

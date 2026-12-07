-- OTEL1: per-data-point de-duplication of the OTel data (docs/questions/T18-q3.md, owner-approved 2026-12-03).
-- Step 1 of 3 (1806 tables, 1807 copy, 1808 swap; the old tables stay as <name>_pre_otel1, recovery path). ClickHouse cannot change an engine in place, so each of the seven
-- otel_* tables and the four Claude Code fact tables is rebuilt as `<name>_v2`, a ReplacingMergeTree whose sorting key ends in a
-- key column computed by the table itself (a MATERIALIZED column: every insert, whether from a landing view, the quarantine replay
-- or the backfill, gets the same key from the same stored columns). Readers collapse duplicates with FINAL (hand-off OTEL1).
--   otel_*: PointKey = sipHash128 over a signal tag, the org stamp, the service, a FROZEN list of identity attribute keys (read by key, so
--           map order does not matter and attributes the allow-list gains later do not change a key), the instants and the value columns
--           of one data point; gitai.auth.subject is in the list, so two people never share a key; the replay's resource markers are not.
--   fact_*: RowKey = sipHash128 over a tag and every column except person_id (always NULL, filled at query time).
-- Every statement is CREATE ... IF NOT EXISTS, so a re-run after a failure changes nothing that exists.
CREATE TABLE IF NOT EXISTS {{CH_DB}}.otel_logs_v2 (
	Timestamp DateTime64(9) CODEC(Delta(8), ZSTD(1)),
	TimestampTime DateTime DEFAULT toDateTime(Timestamp),
	TraceId String CODEC(ZSTD(1)),
	SpanId String CODEC(ZSTD(1)),
	TraceFlags UInt8,
	SeverityText LowCardinality(String) CODEC(ZSTD(1)),
	SeverityNumber UInt8,
	ServiceName LowCardinality(String) CODEC(ZSTD(1)),
	Body String CODEC(ZSTD(1)),
	ResourceSchemaUrl LowCardinality(String) CODEC(ZSTD(1)),
	ResourceAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
	ScopeSchemaUrl LowCardinality(String) CODEC(ZSTD(1)),
	ScopeName String CODEC(ZSTD(1)),
	ScopeVersion LowCardinality(String) CODEC(ZSTD(1)),
	ScopeAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
	LogAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),

	PointKey FixedString(16) MATERIALIZED sipHash128('log', ResourceAttributes['gitai.org_id'], ServiceName, Timestamp, TraceId, SpanId, SeverityNumber, Body, [LogAttributes['gitai.auth.subject'], LogAttributes['event.name'], LogAttributes['event.timestamp'], LogAttributes['event.sequence'], LogAttributes['session.id'], LogAttributes['prompt.id'], LogAttributes['request_id'], LogAttributes['tool_use_id'], LogAttributes['user.email'], LogAttributes['model'], LogAttributes['tool_name'], LogAttributes['status_code'], LogAttributes['error'], LogAttributes['attempt'], LogAttributes['decision'], LogAttributes['source'], LogAttributes['success'], LogAttributes['duration_ms'], LogAttributes['cost_usd'], LogAttributes['input_tokens'], LogAttributes['output_tokens'], LogAttributes['cache_read_tokens'], LogAttributes['cache_creation_tokens'], LogAttributes['cost_usd_micros'], LogAttributes['ttft_ms'], LogAttributes['cache_creation_1h_tokens'], LogAttributes['cache_creation_5m_tokens'], LogAttributes['effort'], LogAttributes['query_source'], LogAttributes['speed'], LogAttributes['decision_source'], LogAttributes['decision_type'], LogAttributes['tool_input_size_bytes'], LogAttributes['tool_result_size_bytes']]),
	INDEX idx_trace_id TraceId TYPE bloom_filter(0.001) GRANULARITY 1,
	INDEX idx_res_attr_key mapKeys(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_res_attr_value mapValues(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_scope_attr_key mapKeys(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_scope_attr_value mapValues(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_log_attr_key mapKeys(LogAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_log_attr_value mapValues(LogAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_body Body TYPE tokenbf_v1(32768, 3, 0) GRANULARITY 8
) ENGINE = ReplacingMergeTree
PARTITION BY toDate(TimestampTime)
PRIMARY KEY (ServiceName, TimestampTime)
ORDER BY (ServiceName, TimestampTime, PointKey)
TTL TimestampTime + toIntervalDay(90)
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

CREATE TABLE IF NOT EXISTS {{CH_DB}}.otel_traces_v2 (
	Timestamp DateTime64(9) CODEC(Delta, ZSTD(1)),
	TraceId String CODEC(ZSTD(1)),
	SpanId String CODEC(ZSTD(1)),
	ParentSpanId String CODEC(ZSTD(1)),
	TraceState String CODEC(ZSTD(1)),
	SpanName LowCardinality(String) CODEC(ZSTD(1)),
	SpanKind LowCardinality(String) CODEC(ZSTD(1)),
	ServiceName LowCardinality(String) CODEC(ZSTD(1)),
	ResourceAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
	ScopeName String CODEC(ZSTD(1)),
	ScopeVersion String CODEC(ZSTD(1)),
	SpanAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
	Duration UInt64 CODEC(ZSTD(1)),
	StatusCode LowCardinality(String) CODEC(ZSTD(1)),
	StatusMessage String CODEC(ZSTD(1)),
	Events Nested (
		Timestamp DateTime64(9),
		Name LowCardinality(String),
		Attributes Map(LowCardinality(String), String)
	) CODEC(ZSTD(1)),
	Links Nested (
		TraceId String,
		SpanId String,
		TraceState String,
		Attributes Map(LowCardinality(String), String)
	) CODEC(ZSTD(1)),
	PointKey FixedString(16) MATERIALIZED sipHash128('span', ResourceAttributes['gitai.org_id'], ServiceName, Timestamp, TraceId, SpanId, ParentSpanId, SpanKind, [SpanAttributes['gitai.auth.subject'], SpanAttributes['session.id']], Duration, StatusCode),
	INDEX idx_trace_id TraceId TYPE bloom_filter(0.001) GRANULARITY 1,
	INDEX idx_res_attr_key mapKeys(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_res_attr_value mapValues(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_span_attr_key mapKeys(SpanAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_span_attr_value mapValues(SpanAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_duration Duration TYPE minmax GRANULARITY 1
) ENGINE = ReplacingMergeTree
PARTITION BY toDate(Timestamp)
PRIMARY KEY (ServiceName, SpanName, toDateTime(Timestamp))
ORDER BY (ServiceName, SpanName, toDateTime(Timestamp), PointKey)
TTL toDate(Timestamp) + toIntervalDay(90)
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

CREATE TABLE IF NOT EXISTS {{CH_DB}}.otel_metrics_sum_v2 (
    ResourceAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    ResourceSchemaUrl String CODEC(ZSTD(1)),
    ScopeName String CODEC(ZSTD(1)),
    ScopeVersion String CODEC(ZSTD(1)),
    ScopeAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    ScopeDroppedAttrCount UInt32 CODEC(ZSTD(1)),
    ScopeSchemaUrl String CODEC(ZSTD(1)),
    ServiceName LowCardinality(String) CODEC(ZSTD(1)),
    MetricName String CODEC(ZSTD(1)),
    MetricDescription String CODEC(ZSTD(1)),
    MetricUnit String CODEC(ZSTD(1)),
    Attributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
	StartTimeUnix DateTime64(9) CODEC(Delta, ZSTD(1)),
	TimeUnix DateTime64(9) CODEC(Delta, ZSTD(1)),
	Value Float64 CODEC(ZSTD(1)),
	Flags UInt32  CODEC(ZSTD(1)),
    Exemplars Nested (
		FilteredAttributes Map(LowCardinality(String), String),
		TimeUnix DateTime64(9),
		Value Float64,
		SpanId String,
		TraceId String
    ) CODEC(ZSTD(1)),
    AggregationTemporality Int32 CODEC(ZSTD(1)),
	IsMonotonic Boolean CODEC(Delta, ZSTD(1)),
	PointKey FixedString(16) MATERIALIZED sipHash128('sum', ResourceAttributes['gitai.org_id'], ServiceName, MetricName, [Attributes['gitai.auth.subject'], if(Attributes['session.id'] != '', Attributes['session.id'], ResourceAttributes['session.id']), if(Attributes['user.email'] != '', Attributes['user.email'], ResourceAttributes['user.email']), Attributes['model'], Attributes['type'], Attributes['tool_name'], Attributes['decision'], Attributes['source'], Attributes['language'], Attributes['vcs.repository.url.full'], Attributes['effort'], Attributes['query_source'], Attributes['start_type'], Attributes['speed'], Attributes['skill.name'], ResourceAttributes['service.version']], StartTimeUnix, TimeUnix, Value, Flags, AggregationTemporality, IsMonotonic),
	INDEX idx_res_attr_key mapKeys(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_res_attr_value mapValues(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_scope_attr_key mapKeys(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_scope_attr_value mapValues(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_attr_key mapKeys(Attributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_attr_value mapValues(Attributes) TYPE bloom_filter(0.01) GRANULARITY 1
) ENGINE = ReplacingMergeTree
PARTITION BY toDate(TimeUnix)
PRIMARY KEY (ServiceName, MetricName, toUnixTimestamp64Nano(TimeUnix))
ORDER BY (ServiceName, MetricName, toUnixTimestamp64Nano(TimeUnix), PointKey)
TTL toDateTime(TimeUnix) + toIntervalDay(90)
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

CREATE TABLE IF NOT EXISTS {{CH_DB}}.otel_metrics_gauge_v2 (
    ResourceAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    ResourceSchemaUrl String CODEC(ZSTD(1)),
    ScopeName String CODEC(ZSTD(1)),
    ScopeVersion String CODEC(ZSTD(1)),
    ScopeAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    ScopeDroppedAttrCount UInt32 CODEC(ZSTD(1)),
    ScopeSchemaUrl String CODEC(ZSTD(1)),
    ServiceName LowCardinality(String) CODEC(ZSTD(1)),
    MetricName String CODEC(ZSTD(1)),
    MetricDescription String CODEC(ZSTD(1)),
    MetricUnit String CODEC(ZSTD(1)),
    Attributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    StartTimeUnix DateTime64(9) CODEC(Delta, ZSTD(1)),
    TimeUnix DateTime64(9) CODEC(Delta, ZSTD(1)),
    Value Float64 CODEC(ZSTD(1)),
    Flags UInt32 CODEC(ZSTD(1)),
    Exemplars Nested (
		FilteredAttributes Map(LowCardinality(String), String),
		TimeUnix DateTime64(9),
		Value Float64,
		SpanId String,
		TraceId String
    ) CODEC(ZSTD(1)),
	PointKey FixedString(16) MATERIALIZED sipHash128('gauge', ResourceAttributes['gitai.org_id'], ServiceName, MetricName, [Attributes['gitai.auth.subject'], if(Attributes['session.id'] != '', Attributes['session.id'], ResourceAttributes['session.id']), if(Attributes['user.email'] != '', Attributes['user.email'], ResourceAttributes['user.email']), Attributes['model'], Attributes['type'], Attributes['tool_name'], Attributes['decision'], Attributes['source'], Attributes['language'], Attributes['vcs.repository.url.full'], Attributes['effort'], Attributes['query_source'], Attributes['start_type'], Attributes['speed'], Attributes['skill.name'], ResourceAttributes['service.version']], StartTimeUnix, TimeUnix, Value, Flags),
	INDEX idx_res_attr_key mapKeys(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_res_attr_value mapValues(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_scope_attr_key mapKeys(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_scope_attr_value mapValues(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_attr_key mapKeys(Attributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_attr_value mapValues(Attributes) TYPE bloom_filter(0.01) GRANULARITY 1
) ENGINE = ReplacingMergeTree
PARTITION BY toDate(TimeUnix)
PRIMARY KEY (ServiceName, MetricName, toUnixTimestamp64Nano(TimeUnix))
ORDER BY (ServiceName, MetricName, toUnixTimestamp64Nano(TimeUnix), PointKey)
TTL toDateTime(TimeUnix) + toIntervalDay(90)
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

CREATE TABLE IF NOT EXISTS {{CH_DB}}.otel_metrics_histogram_v2 (
    ResourceAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    ResourceSchemaUrl String CODEC(ZSTD(1)),
    ScopeName String CODEC(ZSTD(1)),
    ScopeVersion String CODEC(ZSTD(1)),
    ScopeAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    ScopeDroppedAttrCount UInt32 CODEC(ZSTD(1)),
    ScopeSchemaUrl String CODEC(ZSTD(1)),
    ServiceName LowCardinality(String) CODEC(ZSTD(1)),
    MetricName String CODEC(ZSTD(1)),
    MetricDescription String CODEC(ZSTD(1)),
    MetricUnit String CODEC(ZSTD(1)),
    Attributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
	StartTimeUnix DateTime64(9) CODEC(Delta, ZSTD(1)),
	TimeUnix DateTime64(9) CODEC(Delta, ZSTD(1)),
    Count UInt64 CODEC(Delta, ZSTD(1)),
    Sum Float64 CODEC(ZSTD(1)),
    BucketCounts Array(UInt64) CODEC(ZSTD(1)),
    ExplicitBounds Array(Float64) CODEC(ZSTD(1)),
	Exemplars Nested (
		FilteredAttributes Map(LowCardinality(String), String),
		TimeUnix DateTime64(9),
		Value Float64,
		SpanId String,
		TraceId String
    ) CODEC(ZSTD(1)),
    Flags UInt32 CODEC(ZSTD(1)),
    Min Float64 CODEC(ZSTD(1)),
    Max Float64 CODEC(ZSTD(1)),
		AggregationTemporality Int32 CODEC(ZSTD(1)),
	PointKey FixedString(16) MATERIALIZED sipHash128('histogram', ResourceAttributes['gitai.org_id'], ServiceName, MetricName, [Attributes['gitai.auth.subject'], if(Attributes['session.id'] != '', Attributes['session.id'], ResourceAttributes['session.id']), if(Attributes['user.email'] != '', Attributes['user.email'], ResourceAttributes['user.email']), Attributes['model'], Attributes['type'], Attributes['tool_name'], Attributes['decision'], Attributes['source'], Attributes['language'], Attributes['vcs.repository.url.full'], Attributes['effort'], Attributes['query_source'], Attributes['start_type'], Attributes['speed'], Attributes['skill.name'], ResourceAttributes['service.version']], StartTimeUnix, TimeUnix, Count, Sum, BucketCounts, ExplicitBounds, Flags, Min, Max, AggregationTemporality),
	INDEX idx_res_attr_key mapKeys(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_res_attr_value mapValues(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_scope_attr_key mapKeys(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_scope_attr_value mapValues(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_attr_key mapKeys(Attributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_attr_value mapValues(Attributes) TYPE bloom_filter(0.01) GRANULARITY 1
) ENGINE = ReplacingMergeTree
PARTITION BY toDate(TimeUnix)
PRIMARY KEY (ServiceName, MetricName, toUnixTimestamp64Nano(TimeUnix))
ORDER BY (ServiceName, MetricName, toUnixTimestamp64Nano(TimeUnix), PointKey)
TTL toDateTime(TimeUnix) + toIntervalDay(90)
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

CREATE TABLE IF NOT EXISTS {{CH_DB}}.otel_metrics_exponential_histogram_v2 (
    ResourceAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    ResourceSchemaUrl String CODEC(ZSTD(1)),
    ScopeName String CODEC(ZSTD(1)),
    ScopeVersion String CODEC(ZSTD(1)),
    ScopeAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    ScopeDroppedAttrCount UInt32 CODEC(ZSTD(1)),
    ScopeSchemaUrl String CODEC(ZSTD(1)),
    ServiceName LowCardinality(String) CODEC(ZSTD(1)),
    MetricName String CODEC(ZSTD(1)),
    MetricDescription String CODEC(ZSTD(1)),
    MetricUnit String CODEC(ZSTD(1)),
    Attributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
	StartTimeUnix DateTime64(9) CODEC(Delta, ZSTD(1)),
	TimeUnix DateTime64(9) CODEC(Delta, ZSTD(1)),
    Count UInt64 CODEC(Delta, ZSTD(1)),
    Sum Float64 CODEC(ZSTD(1)),
    Scale Int32 CODEC(ZSTD(1)),
    ZeroCount UInt64 CODEC(ZSTD(1)),
	PositiveOffset Int32 CODEC(ZSTD(1)),
	PositiveBucketCounts Array(UInt64) CODEC(ZSTD(1)),
	NegativeOffset Int32 CODEC(ZSTD(1)),
	NegativeBucketCounts Array(UInt64) CODEC(ZSTD(1)),
	Exemplars Nested (
		FilteredAttributes Map(LowCardinality(String), String),
		TimeUnix DateTime64(9),
		Value Float64,
		SpanId String,
		TraceId String
    ) CODEC(ZSTD(1)),
    Flags UInt32  CODEC(ZSTD(1)),
    Min Float64 CODEC(ZSTD(1)),
    Max Float64 CODEC(ZSTD(1)),
		AggregationTemporality Int32 CODEC(ZSTD(1)),
	PointKey FixedString(16) MATERIALIZED sipHash128('exp_histogram', ResourceAttributes['gitai.org_id'], ServiceName, MetricName, [Attributes['gitai.auth.subject'], if(Attributes['session.id'] != '', Attributes['session.id'], ResourceAttributes['session.id']), if(Attributes['user.email'] != '', Attributes['user.email'], ResourceAttributes['user.email']), Attributes['model'], Attributes['type'], Attributes['tool_name'], Attributes['decision'], Attributes['source'], Attributes['language'], Attributes['vcs.repository.url.full'], Attributes['effort'], Attributes['query_source'], Attributes['start_type'], Attributes['speed'], Attributes['skill.name'], ResourceAttributes['service.version']], StartTimeUnix, TimeUnix, Count, Sum, Scale, ZeroCount, PositiveOffset, PositiveBucketCounts, NegativeOffset, NegativeBucketCounts, Flags, Min, Max, AggregationTemporality),
	INDEX idx_res_attr_key mapKeys(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_res_attr_value mapValues(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_scope_attr_key mapKeys(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_scope_attr_value mapValues(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_attr_key mapKeys(Attributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_attr_value mapValues(Attributes) TYPE bloom_filter(0.01) GRANULARITY 1
) ENGINE = ReplacingMergeTree
PARTITION BY toDate(TimeUnix)
PRIMARY KEY (ServiceName, MetricName, toUnixTimestamp64Nano(TimeUnix))
ORDER BY (ServiceName, MetricName, toUnixTimestamp64Nano(TimeUnix), PointKey)
TTL toDateTime(TimeUnix) + toIntervalDay(90)
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

CREATE TABLE IF NOT EXISTS {{CH_DB}}.otel_metrics_summary_v2 (
    ResourceAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    ResourceSchemaUrl String CODEC(ZSTD(1)),
    ScopeName String CODEC(ZSTD(1)),
    ScopeVersion String CODEC(ZSTD(1)),
    ScopeAttributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
    ScopeDroppedAttrCount UInt32 CODEC(ZSTD(1)),
    ScopeSchemaUrl String CODEC(ZSTD(1)),
    ServiceName LowCardinality(String) CODEC(ZSTD(1)),
    MetricName String CODEC(ZSTD(1)),
    MetricDescription String CODEC(ZSTD(1)),
    MetricUnit String CODEC(ZSTD(1)),
    Attributes Map(LowCardinality(String), String) CODEC(ZSTD(1)),
	StartTimeUnix DateTime64(9) CODEC(Delta, ZSTD(1)),
	TimeUnix DateTime64(9) CODEC(Delta, ZSTD(1)),
    Count UInt64 CODEC(Delta, ZSTD(1)),
    Sum Float64 CODEC(ZSTD(1)),
    ValueAtQuantiles Nested(
		Quantile Float64,
		Value Float64
	) CODEC(ZSTD(1)),
    Flags UInt32  CODEC(ZSTD(1)),
	PointKey FixedString(16) MATERIALIZED sipHash128('summary', ResourceAttributes['gitai.org_id'], ServiceName, MetricName, [Attributes['gitai.auth.subject'], if(Attributes['session.id'] != '', Attributes['session.id'], ResourceAttributes['session.id']), if(Attributes['user.email'] != '', Attributes['user.email'], ResourceAttributes['user.email']), Attributes['model'], Attributes['type'], Attributes['tool_name'], Attributes['decision'], Attributes['source'], Attributes['language'], Attributes['vcs.repository.url.full'], Attributes['effort'], Attributes['query_source'], Attributes['start_type'], Attributes['speed'], Attributes['skill.name'], ResourceAttributes['service.version']], StartTimeUnix, TimeUnix, Count, Sum, `ValueAtQuantiles.Quantile`, `ValueAtQuantiles.Value`, Flags),
	INDEX idx_res_attr_key mapKeys(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_res_attr_value mapValues(ResourceAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_scope_attr_key mapKeys(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_scope_attr_value mapValues(ScopeAttributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_attr_key mapKeys(Attributes) TYPE bloom_filter(0.01) GRANULARITY 1,
	INDEX idx_attr_value mapValues(Attributes) TYPE bloom_filter(0.01) GRANULARITY 1
) ENGINE = ReplacingMergeTree
PARTITION BY toDate(TimeUnix)
PRIMARY KEY (ServiceName, MetricName, toUnixTimestamp64Nano(TimeUnix))
ORDER BY (ServiceName, MetricName, toUnixTimestamp64Nano(TimeUnix), PointKey)
TTL toDateTime(TimeUnix) + toIntervalDay(90)
SETTINGS index_granularity = 8192, ttl_only_drop_parts = 1, non_replicated_deduplication_window = 1000;

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_edit_decisions_v2 (
  org_id UUID, ts DateTime64(3, 'UTC'), email String, person_id Nullable(UUID), session_id String, repo_url String,
  tool LowCardinality(String), tool_name LowCardinality(String), decision LowCardinality(String),
  source LowCardinality(String), language LowCardinality(String), count UInt64,
  RowKey FixedString(16) MATERIALIZED sipHash128('edit_decision', org_id, ts, email, session_id, repo_url, tool, tool_name, decision, source, language, count)
) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMM(ts) ORDER BY (org_id, tool, ts, session_id, RowKey)
SETTINGS non_replicated_deduplication_window = 1000;

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_cc_cost_v2 (
  org_id UUID, ts DateTime64(3, 'UTC'), email String, person_id Nullable(UUID), session_id String, repo_url String,
  tool LowCardinality(String), model LowCardinality(String), skill String, plugin String, mcp_server String,
  cost_usd Float64, input_tokens UInt64, output_tokens UInt64, cache_read_tokens UInt64, cache_creation_tokens UInt64,
  RowKey FixedString(16) MATERIALIZED sipHash128('cc_cost', org_id, ts, email, session_id, repo_url, tool, model, skill, plugin, mcp_server, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens)
) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMM(ts) ORDER BY (org_id, tool, ts, session_id, RowKey)
SETTINGS non_replicated_deduplication_window = 1000;

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_active_time_v2 (
  org_id UUID, ts DateTime64(3, 'UTC'), email String, person_id Nullable(UUID), session_id String,
  tool LowCardinality(String), type LowCardinality(String), seconds Float64,
  RowKey FixedString(16) MATERIALIZED sipHash128('active_time', org_id, ts, email, session_id, tool, type, seconds)
) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMM(ts) ORDER BY (org_id, tool, ts, session_id, RowKey)
SETTINGS non_replicated_deduplication_window = 1000;

CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_cc_api_errors_v2 (
  org_id UUID, ts DateTime64(3, 'UTC'), email String, session_id String, tool LowCardinality(String),
  model LowCardinality(String), status String, error String, attempt UInt16,
  RowKey FixedString(16) MATERIALIZED sipHash128('cc_api_error', org_id, ts, email, session_id, tool, model, status, error, attempt)
) ENGINE = ReplacingMergeTree PARTITION BY toYYYYMM(ts) ORDER BY (org_id, tool, ts, session_id, RowKey)
SETTINGS non_replicated_deduplication_window = 1000;

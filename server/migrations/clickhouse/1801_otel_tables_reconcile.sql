-- T18 reconcile of the seeded OTel DDL (0402) with the exporter's own DDL at contrib v0.120.0 (exporter/clickhouseexporter:
-- exporter_logs.go, exporter_traces.go, internal/*_metrics.go). Compared: the 7 tables exist in both databases with the exporter's
-- column names, types, ORDER BY and PARTITION BY, and the exporter's INSERT column lists are subsets of them. No table was missing.
-- This file only guarantees the fact-table columns T18's materialized views write (all already exist in 0401; no-ops there).
ALTER TABLE {{CH_DB}}.fact_edit_decisions ADD COLUMN IF NOT EXISTS tool_name LowCardinality(String);
ALTER TABLE {{CH_DB}}.fact_edit_decisions ADD COLUMN IF NOT EXISTS decision LowCardinality(String);
ALTER TABLE {{CH_DB}}.fact_edit_decisions ADD COLUMN IF NOT EXISTS source LowCardinality(String);
ALTER TABLE {{CH_DB}}.fact_edit_decisions ADD COLUMN IF NOT EXISTS language LowCardinality(String);
ALTER TABLE {{CH_DB}}.fact_cc_cost ADD COLUMN IF NOT EXISTS skill String;
ALTER TABLE {{CH_DB}}.fact_cc_cost ADD COLUMN IF NOT EXISTS plugin String;
ALTER TABLE {{CH_DB}}.fact_cc_cost ADD COLUMN IF NOT EXISTS mcp_server String;
ALTER TABLE {{CH_DB}}.fact_cc_cost ADD COLUMN IF NOT EXISTS cache_read_tokens UInt64;
ALTER TABLE {{CH_DB}}.fact_cc_cost ADD COLUMN IF NOT EXISTS cache_creation_tokens UInt64;
ALTER TABLE {{CH_DB}}.fact_active_time ADD COLUMN IF NOT EXISTS seconds Float64;
ALTER TABLE {{CH_DB}}.fact_cc_api_errors ADD COLUMN IF NOT EXISTS attempt UInt16;

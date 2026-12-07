-- OTEL1 step 2 of 3: copy every existing row into the new tables (the key column is computed on insert). Repeatable: a second run
-- inserts the same keys again, which a ReplacingMergeTree collapses (or block-level dedupe drops). Run `api migrate` with the otel
-- collector at 0 replicas (deploy/otel-collector/README.md): rows that reach an old table after this copy and before the swap in 1808
-- are not in the new table; after the swap the delta re-copy in the README (INSERT ... SELECT from <name>_pre_otel1) brings them over.
-- The migration client's request timeout is 30 s: a table too big for one statement is copied by hand first (same statement).
INSERT INTO {{CH_DB}}.otel_logs_v2 SELECT * FROM {{CH_DB}}.otel_logs;
INSERT INTO {{CH_DB}}.otel_traces_v2 SELECT * FROM {{CH_DB}}.otel_traces;
INSERT INTO {{CH_DB}}.otel_metrics_sum_v2 SELECT * FROM {{CH_DB}}.otel_metrics_sum;
INSERT INTO {{CH_DB}}.otel_metrics_gauge_v2 SELECT * FROM {{CH_DB}}.otel_metrics_gauge;
INSERT INTO {{CH_DB}}.otel_metrics_histogram_v2 SELECT * FROM {{CH_DB}}.otel_metrics_histogram;
INSERT INTO {{CH_DB}}.otel_metrics_exponential_histogram_v2 SELECT * FROM {{CH_DB}}.otel_metrics_exponential_histogram;
INSERT INTO {{CH_DB}}.otel_metrics_summary_v2 SELECT * FROM {{CH_DB}}.otel_metrics_summary;
INSERT INTO {{CH_DB}}.fact_edit_decisions_v2 SELECT * FROM {{CH_DB}}.fact_edit_decisions;
INSERT INTO {{CH_DB}}.fact_cc_cost_v2 SELECT * FROM {{CH_DB}}.fact_cc_cost;
INSERT INTO {{CH_DB}}.fact_active_time_v2 SELECT * FROM {{CH_DB}}.fact_active_time;
INSERT INTO {{CH_DB}}.fact_cc_api_errors_v2 SELECT * FROM {{CH_DB}}.fact_cc_api_errors;

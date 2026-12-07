-- OTEL1 step 3 of 3: per table, EXCHANGE TABLES swaps the new table in atomically (no instant without the name), then the old table, now
-- named <name>_v2, is renamed <name>_pre_otel1 and kept as the recovery path (a later migration drops them; no drop in this release).
-- Views refer to tables by name and keep working. Not re-runnable after a partial run: the first EXCHANGE of a finished table fails
-- because <name>_v2 is gone, a loud stop that loses nothing; recovery is in docs/handoffs/OTEL1.md ("Recovery of a partial swap").
EXCHANGE TABLES {{CH_DB}}.otel_logs AND {{CH_DB}}.otel_logs_v2;
RENAME TABLE {{CH_DB}}.otel_logs_v2 TO {{CH_DB}}.otel_logs_pre_otel1;
EXCHANGE TABLES {{CH_DB}}.otel_traces AND {{CH_DB}}.otel_traces_v2;
RENAME TABLE {{CH_DB}}.otel_traces_v2 TO {{CH_DB}}.otel_traces_pre_otel1;
EXCHANGE TABLES {{CH_DB}}.otel_metrics_sum AND {{CH_DB}}.otel_metrics_sum_v2;
RENAME TABLE {{CH_DB}}.otel_metrics_sum_v2 TO {{CH_DB}}.otel_metrics_sum_pre_otel1;
EXCHANGE TABLES {{CH_DB}}.otel_metrics_gauge AND {{CH_DB}}.otel_metrics_gauge_v2;
RENAME TABLE {{CH_DB}}.otel_metrics_gauge_v2 TO {{CH_DB}}.otel_metrics_gauge_pre_otel1;
EXCHANGE TABLES {{CH_DB}}.otel_metrics_histogram AND {{CH_DB}}.otel_metrics_histogram_v2;
RENAME TABLE {{CH_DB}}.otel_metrics_histogram_v2 TO {{CH_DB}}.otel_metrics_histogram_pre_otel1;
EXCHANGE TABLES {{CH_DB}}.otel_metrics_exponential_histogram AND {{CH_DB}}.otel_metrics_exponential_histogram_v2;
RENAME TABLE {{CH_DB}}.otel_metrics_exponential_histogram_v2 TO {{CH_DB}}.otel_metrics_exponential_histogram_pre_otel1;
EXCHANGE TABLES {{CH_DB}}.otel_metrics_summary AND {{CH_DB}}.otel_metrics_summary_v2;
RENAME TABLE {{CH_DB}}.otel_metrics_summary_v2 TO {{CH_DB}}.otel_metrics_summary_pre_otel1;
EXCHANGE TABLES {{CH_DB}}.fact_edit_decisions AND {{CH_DB}}.fact_edit_decisions_v2;
RENAME TABLE {{CH_DB}}.fact_edit_decisions_v2 TO {{CH_DB}}.fact_edit_decisions_pre_otel1;
EXCHANGE TABLES {{CH_DB}}.fact_cc_cost AND {{CH_DB}}.fact_cc_cost_v2;
RENAME TABLE {{CH_DB}}.fact_cc_cost_v2 TO {{CH_DB}}.fact_cc_cost_pre_otel1;
EXCHANGE TABLES {{CH_DB}}.fact_active_time AND {{CH_DB}}.fact_active_time_v2;
RENAME TABLE {{CH_DB}}.fact_active_time_v2 TO {{CH_DB}}.fact_active_time_pre_otel1;
EXCHANGE TABLES {{CH_DB}}.fact_cc_api_errors AND {{CH_DB}}.fact_cc_api_errors_v2;
RENAME TABLE {{CH_DB}}.fact_cc_api_errors_v2 TO {{CH_DB}}.fact_cc_api_errors_pre_otel1;

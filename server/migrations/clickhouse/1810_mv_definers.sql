-- CHU1 (T18-q4): materialized views run as their definer. A view runs with the privileges of the user who inserts, unless
-- it has a definer. The write-only collector user (gitai_collector, created by `api migrate` or, on Azure, by the
-- ClickHouseInstallation) has no SELECT on the landing tables and no INSERT on {{CH_DB}}.*, so every view that its inserts
-- trigger runs as the migration user. Numbered after 1804 because it alters the views of 0402, 1802 and 1804 (the runner
-- applies files in version order). Add DEFINER = CURRENT_USER SQL SECURITY DEFINER to every view created after this file.
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_sum MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_gauge MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_histogram MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_exponential_histogram MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_metrics_summary MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_logs MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}_landing.mv_scrub_otel_traces MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}.mv_fact_edit_decisions MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}.mv_fact_cc_cost_usd MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}.mv_fact_cc_tokens MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}.mv_fact_active_time MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}.mv_fact_cc_api_errors MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_DB}}.otel_traces_trace_id_ts_mv MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_traces_trace_id_ts_mv MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER;

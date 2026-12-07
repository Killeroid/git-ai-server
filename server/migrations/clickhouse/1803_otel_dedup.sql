-- T18 (R4): drop an identical insert block seen again within the last 1000 blocks, so re-posting the same OTLP request does not double count.
-- Needs deduplicate_blocks_in_dependent_materialized_views = 1 on the collector's insert (config.yaml connection_params) so the views' inserts are checked too.
-- A retry that is batched differently is not covered (docs/questions/T18-q3.md).
ALTER TABLE {{CH_DB}}.otel_logs MODIFY SETTING non_replicated_deduplication_window = 1000;
ALTER TABLE {{CH_DB}}.otel_traces MODIFY SETTING non_replicated_deduplication_window = 1000;
ALTER TABLE {{CH_DB}}.otel_metrics_sum MODIFY SETTING non_replicated_deduplication_window = 1000;
ALTER TABLE {{CH_DB}}.otel_metrics_gauge MODIFY SETTING non_replicated_deduplication_window = 1000;
ALTER TABLE {{CH_DB}}.otel_metrics_histogram MODIFY SETTING non_replicated_deduplication_window = 1000;
ALTER TABLE {{CH_DB}}.otel_metrics_exponential_histogram MODIFY SETTING non_replicated_deduplication_window = 1000;
ALTER TABLE {{CH_DB}}.otel_metrics_summary MODIFY SETTING non_replicated_deduplication_window = 1000;
ALTER TABLE {{CH_DB}}.fact_edit_decisions MODIFY SETTING non_replicated_deduplication_window = 1000;
ALTER TABLE {{CH_DB}}.fact_cc_cost MODIFY SETTING non_replicated_deduplication_window = 1000;
ALTER TABLE {{CH_DB}}.fact_active_time MODIFY SETTING non_replicated_deduplication_window = 1000;
ALTER TABLE {{CH_DB}}.fact_cc_api_errors MODIFY SETTING non_replicated_deduplication_window = 1000;

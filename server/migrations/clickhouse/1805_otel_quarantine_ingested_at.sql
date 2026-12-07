-- T18 (R5): when a row reached quarantine, so a replay can move exactly the rows older than a cutoff and purge exactly those.
-- Rows already there get the time of this migration (MATERIALIZE), which is older than any later replay cutoff.
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_logs ADD COLUMN IF NOT EXISTS IngestedAt DateTime64(3, 'UTC') DEFAULT now64(3);
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_logs MATERIALIZE COLUMN IngestedAt;
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_traces ADD COLUMN IF NOT EXISTS IngestedAt DateTime64(3, 'UTC') DEFAULT now64(3);
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_traces MATERIALIZE COLUMN IngestedAt;
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_metrics_sum ADD COLUMN IF NOT EXISTS IngestedAt DateTime64(3, 'UTC') DEFAULT now64(3);
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_metrics_sum MATERIALIZE COLUMN IngestedAt;
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_metrics_gauge ADD COLUMN IF NOT EXISTS IngestedAt DateTime64(3, 'UTC') DEFAULT now64(3);
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_metrics_gauge MATERIALIZE COLUMN IngestedAt;
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_metrics_histogram ADD COLUMN IF NOT EXISTS IngestedAt DateTime64(3, 'UTC') DEFAULT now64(3);
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_metrics_histogram MATERIALIZE COLUMN IngestedAt;
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_metrics_exponential_histogram ADD COLUMN IF NOT EXISTS IngestedAt DateTime64(3, 'UTC') DEFAULT now64(3);
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_metrics_exponential_histogram MATERIALIZE COLUMN IngestedAt;
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_metrics_summary ADD COLUMN IF NOT EXISTS IngestedAt DateTime64(3, 'UTC') DEFAULT now64(3);
ALTER TABLE {{CH_QUARANTINE_DB}}.otel_metrics_summary MATERIALIZE COLUMN IngestedAt;

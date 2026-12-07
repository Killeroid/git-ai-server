-- T39 (09 section 10 E5): what the org pays for seats, one row per month, product, person and team. Written by the worker
-- job `seat_sync` (equal split of a person's monthly seat price over the teams they belong to, SPECS CST-003); a re-run
-- carries a newer `computed_at`, so ReplacingMergeTree keeps the latest (read it with FINAL). Additive and idempotent.
CREATE TABLE IF NOT EXISTS {{CH_DB}}.fact_seat_cost (
  org_id UUID, month Date, product LowCardinality(String), person_id UUID, team_id UUID,
  seats Float32,
  cost Decimal(18, 6), currency LowCardinality(String), computed_at DateTime64(3, 'UTC')
) ENGINE = ReplacingMergeTree(computed_at)
ORDER BY (org_id, month, product, person_id, team_id);

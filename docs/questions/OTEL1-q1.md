# OTEL1-q1: 09 section 3.4 and the fact tables need an amendment

**Needs:** 09 section 3.4 lists `otel_*` and four fact tables as written by T18's views and says nothing about their engine or sort key. OTEL1 changes both (owner-approved, T18-q3).

**Proposed 09 amendment (for the orchestrator):** the seven `gitai.otel_*` tables are `ReplacingMergeTree` ordered by `(..., PointKey)` and `fact_edit_decisions`, `fact_cc_cost`, `fact_active_time`, `fact_cc_api_errors` are `ReplacingMergeTree` ordered by `(org_id, tool, ts, session_id, RowKey)`; `PointKey` and `RowKey` are `FixedString(16) MATERIALIZED sipHash128(...)` columns (definitions in migration 1806). Every reader (Cube models in T35, T50, T41 erasure counts) must read them with `FINAL`; plain `sum()` can double count until a background merge. Migration numbers 1806 to 1808 belong to the T18 range.

**Also open:** the `app.version` and repo attributes of the real recording are an OTEL2 matter; the key deliberately excludes `service.version` and every attribute the allow-list may gain.

**Residual risk of the key:** it hashes a frozen list of attribute keys (hand-off OTEL1). Two series that differ only in an attribute outside that list (`terminal.type`, `app.version`, account attributes) and share name, instant and value collapse to one point under `FINAL`. The old tables stay as `<name>_pre_otel1` until a later migration drops them.

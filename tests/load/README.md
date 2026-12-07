# Load tests (T44)

Proves the ingest path takes 3M git-ai events per day, 5M OTel records per day and 100,000 notes per day (about 3x
the expected peak for 1,000 engineers, D35) without errors or data loss. Implements NFR-003, and the load evidence of
NFR-001 and OPS-010 (the staging run itself is step I6).

| File | Job |
|---|---|
| `gen_batches.py` | Writes unique payloads from the scrubbed fixtures into `data/` (git-ignored) and a `manifest.json` |
| `k6/ingest.js` | k6 1.0.0 script: three scenarios (metrics, otel, notes), thresholds, `out/summary.json` |
| `check_results.py` | After the run: checks ClickHouse, Postgres and the collector for lost data |
| `REPORT-TEMPLATE.md` | I6 copies it to `REPORT-<yyyy-mm-dd>.md` and fills it |
| `test_*.py` | `uv run --group e2e pytest tests/load -q`: generator, checker, k6 script logic under Node with stubbed k6 modules, drift scripts and workflow |

## Prerequisites

- A running stack with the real ingest path: `task stack:up` (dev) or the staging cluster. Never production:
  `check_results.py` exits 2 when `BASE_URL`, `CLICKHOUSE_URL` or `MIGRATE_DATABASE_URL` contains the host in env `PROD_HOST`.
- An API key with scopes `metrics:write` and `notes:write` (`POST /v1/api-keys` as an admin, or SQL in the test env).
  The metrics batches name the fixture repos (`acme/alpha` and friends): register them, or the uploads follow the
  routing rules for unknown repos (09 section 10 G36 item 11).
- A per-user OTel token: `node server/packages/api/dist/main.js mint-otel-token --email loadtest@example.com --minutes 120`
  (in dev `pnpm --filter @gitai/api exec tsx src/main.ts mint-otel-token ...`). OTLP goes through the api proxy, so
  the OTLP latency and the api CPU include proxy overhead. The plain `OTEL_SHARED_TOKEN` works only in `shared` mode.
- Docker (for k6) and `uv`. k6 runs from the `grafana/k6:1.0.0` image; nothing is installed on the host.
- The collector self-metrics on port 8888 and a schema-owner Postgres connection (`MIGRATE_DATABASE_URL`; the app
  role sees no rows through row-level security) reachable from where `check_results.py` runs.

## Smoke run on compose

```sh
export STACK_ID=<id>            # your isolated project; `task stack:id` shows its ports and network
task stack:up

# 1. Payloads. --count must be at least the number of requests of the heaviest scenario, or payloads repeat and
#    ClickHouse de-duplicates them (smoke sends a few hundred requests, full about 40,000 metrics requests; the
#    generator makes unique ids per file, so re-use across the run shows up as a lower event count).
uv run tests/load/gen_batches.py --count 2000 --out tests/load/data

# 2. Load. RUN_ID tags every OTel record (resource attribute loadtest.run_id) and names the run.
mkdir -p tests/load/out
docker run --rm --network <net> -v "$PWD/tests/load:/load" grafana/k6:1.0.0 run \
  -e BASE_URL=http://api:3000 -e API_KEY=<key> -e OTEL_TOKEN=<jwt> -e RUN_ID=smoke-$(date +%s) \
  -e PROFILE=smoke /load/k6/ingest.js

# 3. Check. summary.json (written by k6) supplies run id, start time and the sent counts.
uv run --group e2e tests/load/check_results.py --org-id <org uuid> --summary tests/load/out/summary.json
# or with explicit values:
uv run --group e2e tests/load/check_results.py --org-id <org uuid> --since <rfc3339> --run-id <id> --expect-events N --expect-otel M
```

`BASE_URL` is the api as the k6 container sees it. Profiles (`PROFILE`):

| Profile | Rates | Duration | Thresholds |
|---|---|---|---|
| `smoke` | 10 percent of full | 5 minutes, no spike | enforced (k6 exits 99 when one fails) |
| `local` | one tenth of full | 10 minutes | reported in the summary, not enforced (09 section 10 G38 item 9) |
| `full` | 3M events/day, 5M OTel records/day, 100,000 notes/day | 30 minutes, 5 minutes at 10x, 25 minutes (60 minutes, the I6 run) | enforced |

Request rates come from the manifest: `ceil(3,000,000 / 86,400 / events per batch)` metrics requests per second,
`ceil(5,000,000 / 86,400 / records per batch)` OTel requests per second and 7 notes requests per minute (batches of
10 notes). The scenarios use `ramping-arrival-rate` with flat stages (and 1 second transitions) instead of
`constant-arrival-rate`, so a single scenario can carry the spike and the per-scenario thresholds stay valid.

Thresholds (fail the run): error rate below 0.1 percent for all three scenarios; p95 below 1,000 ms for metrics and
notes upload and below 500 ms for OTLP (D61).

## Reading the results

- k6: the final summary and `tests/load/out/summary.json` (`events`, `otel_records`, `notes`, request counts, and one
  `checks` row per threshold with its value). Only requests answered 200 are counted as sent.
- `check_results.py` prints one `PASS`, `FAIL` or `SKIP` row per check and waits up to 5 minutes (`--wait`) for the
  asynchronous inserts:
  - git-ai events in `gitai.gitai_events_raw FINAL` of the org since the start equal the events sent (the org must otherwise be idle; `--allow-extra` accepts more);
  - OTel records with `loadtest.run_id` in `otel_metrics_sum` plus `otel_logs` (both `FINAL`, scoped to the org through `gitai.org_id`) equal the records sent (the run id is unique, so this run is the only writer);
  - the collector's `otelcol_exporter_send_failed_metric_points` and `..._log_records` are 0;
  - the highest active part count per partition in `system.parts` is below 300;
  - `raw_batches` rows of kind `metrics` and `notes` since the start equal the requests sent (D52: every batch is
    archived), and `note_versions` created since the start are at least the notes sent.
  Every count is scoped to `--org-id` (required). `note_versions` is at least, not exact, because a note can gain a server-side version.
  A `SKIP` row means its expected count was not given; it does not fail the run, so pass `--summary` to avoid them.
- Exit code: 0 all passed, 1 a check failed, 2 refused (production host) or bad usage.

Durability (NFR-009): while a smoke run is going, stop ClickHouse for 30 seconds and start it again (`docker stop` and
`docker start` on your own project's `clickhouse` container; `task stack:ls` shows the project). After recovery `check_results.py` must find every git-ai event, or fail with the missing count; record which in the
report.

## Memory tuning (TS13)

During the metrics and otel scenarios record peak RSS and V8 heap of the api and worker (`kubectl top pod` and the
`process_resident_memory_bytes` and `nodejs_heap_size_used_bytes` metrics, or `docker stats` on compose). The report
proposes final memory requests and limits and `--max-old-space-size` for `deploy/helm/gitai/values.yaml`
(`api.nodeMaxOldSpaceMiB`, `worker.nodeMaxOldSpaceMiB`, T42's placeholders). It is a recommendation for the owner; this
task does not edit T42's files.

## Full run on staging (I6)

Size the cluster as in D35, run the `full` profile for 60 minutes against staging (never production), fill a copy of
`REPORT-TEMPLATE.md` as `REPORT-<yyyy-mm-dd>.md`, and attach the k6 summary and the `check_results.py` output.

## Clean-up

Load rows stay in the stores. Remove them by time range or run id (replace the values):

```sql
-- ClickHouse
ALTER TABLE gitai.gitai_events_raw DELETE WHERE received_at >= '<since>' AND received_at <= '<until>';
ALTER TABLE gitai.otel_metrics_sum DELETE WHERE ResourceAttributes['loadtest.run_id'] = '<run id>';
ALTER TABLE gitai.otel_logs DELETE WHERE ResourceAttributes['loadtest.run_id'] = '<run id>';
-- Postgres: use a throw-away stack or org; derived rows (notes, facts) are not safe to delete by hand.
```

On compose, `task stack:down` removes the whole project and its volumes.

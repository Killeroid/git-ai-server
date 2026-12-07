# Load test report, <yyyy-mm-dd>

Copy this file to `tests/load/REPORT-<yyyy-mm-dd>.md` and fill it (I6). This is the report part of NFR-003 and OPS-010.

## Environment
- Cluster or stack: <staging name, or compose project>
- Commit SHA of the server under test: <sha>
- Node sizes (D35): <api pods and size>, <worker pods and size>, <ClickHouse VM and disk>, <Postgres tier>, <collector replicas>
- k6: `grafana/k6:1.0.0`; generator: `gen_batches.py --count <n>`
- Profile: <smoke, local or full>; run id: <id>; start and end (UTC): <since> to <until>

## Rates
| Scenario | Batch size | Sustained | Spike (10x) | Day-equivalent |
|---|---|---|---|---|
| metrics | <events per batch> | <req/s> | <req/s> | 3,000,000 events |
| otel | <records per batch> | <req/s> | <req/s> | 5,000,000 records |
| notes | 10 notes | 7 per minute | 70 per minute | 100,000 notes |

## k6 summary
Paste `tests/load/out/summary.json` and the end-of-run k6 summary unedited.

| Threshold | Limit | Result |
|---|---|---|
| metrics error rate | < 0.001 | |
| otel error rate | < 0.001 | |
| notes error rate | < 0.001 | |
| metrics p95 | < 1,000 ms | |
| notes p95 | < 1,000 ms | |
| otel p95 | < 500 ms | |

## check_results.py output
Paste the unedited table and the exit code.

```
<output>
```

## Durability check (NFR-009)
ClickHouse stopped for 30 s during a smoke run: <every git-ai event found after recovery, or the missing count>.
Example of the expected line: `PASS git-ai events  found 4100, expected at least 4100`.

## Resource peaks
| Component | CPU peak | Memory peak (RSS) | V8 heap peak | Source |
|---|---|---|---|---|
| api (includes the OTLP proxy overhead) | | | | `kubectl top` or Azure Monitor |
| worker | | | | |
| otel collector | | | | |
| ClickHouse | | | | |
| Postgres | | | | |

Proposed Helm values (a recommendation for the owner; T42 files are not edited here): `api.nodeMaxOldSpaceMiB` <n>, `worker.nodeMaxOldSpaceMiB` <n>, api memory request and limit <a>/<b>, worker memory request and limit <c>/<d>.

## ClickHouse disk growth
| Measure | Value |
|---|---|
| Disk used before and after (GB) | |
| Rows added (events, OTel metrics, OTel logs) | |
| GB per day at the tested rates | |
| Extrapolated 12 months (GB), with the 400-day TTL on raw events | |

## Verdict
<PASS or FAIL, one paragraph: thresholds, data completeness, headroom, and what to change before the pilot.>

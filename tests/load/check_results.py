#!/usr/bin/env python3
"""Check that a load run lost no data (T44: NFR-003, NFR-009, NFR-001 load evidence, D52).

Usage:
  uv run --group e2e tests/load/check_results.py --since <rfc3339> --run-id <id> \
      --org-id <uuid> --expect-events N --expect-otel M [--summary tests/load/out/summary.json]

Exit 0: every check passed (SKIP rows are shown and do not fail). Exit 1: a check failed.
Exit 2: refused to run (BASE_URL, CLICKHOUSE_URL or MIGRATE_DATABASE_URL contains the host in env PROD_HOST) or bad
usage.

Every count is scoped to --org-id. OTel records must match the sent count exactly (they carry this run's unique id,
so this run is the only writer). Event counts must match exactly too, which assumes an otherwise idle org; pass
--allow-extra when other writers share it (then at least). note_versions is always "at least": a note can gain a
server-side version.

Environment (the compose names, see deploy/compose/.env.example): CLICKHOUSE_URL, CLICKHOUSE_USER,
CLICKHOUSE_PASSWORD, CLICKHOUSE_DB, MIGRATE_DATABASE_URL (a schema-owner connection: the app role is
subject to row-level security and would see no rows), BASE_URL and PROD_HOST (guard only).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.parse
import urllib.request
from collections.abc import Callable, Mapping
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Protocol

MAX_ACTIVE_PARTS = 300
WAIT_SECONDS = 300
POLL_SECONDS = 10


class Refused(Exception):
    """The run targets production."""


class Backends(Protocol):
    def clickhouse_int(self, sql: str, params: dict[str, str]) -> int: ...
    def postgres_int(self, sql: str, params: tuple) -> int: ...
    def collector_metrics(self) -> str: ...


@dataclass(frozen=True)
class Expectations:
    events: int
    otel: int
    metrics_requests: int | None = None
    notes_requests: int | None = None
    notes: int | None = None
    exact: bool = True  # False (--allow-extra): other writers share the org, so events may exceed the sent count


@dataclass(frozen=True)
class Result:
    name: str
    status: str  # PASS, FAIL or SKIP
    detail: str


def guard_prod(env: Mapping[str, str]) -> None:
    prod = env.get("PROD_HOST", "")
    for var in ("BASE_URL", "CLICKHOUSE_URL", "MIGRATE_DATABASE_URL"):
        if prod and prod in env.get(var, ""):
            raise Refused(f"refusing to run: {var} contains the production host {prod}")


def ch_datetime(rfc3339: str) -> str:
    """RFC 3339 to the UTC text ClickHouse reads as DateTime64(3)."""
    ts = datetime.fromisoformat(rfc3339).astimezone(UTC)
    return ts.strftime("%Y-%m-%d %H:%M:%S.") + f"{ts.microsecond // 1000:03d}"


def sum_metric(text: str, name: str) -> float:
    """Sum every series of a Prometheus counter, with or without the `_total` suffix."""
    pattern = re.compile(
        rf"^{re.escape(name)}(?:_total)?(?:\{{[^}}]*\}})?\s+([0-9.eE+-]+)\s*$",
        re.MULTILINE,
    )
    return sum(float(m.group(1)) for m in pattern.finditer(text))


def _geq(name: str, got: int, want: int) -> Result:
    return Result(
        name,
        "PASS" if got >= want else "FAIL",
        f"found {got}, expected at least {want}",
    )


def _count(name: str, got: int, want: int, exact: bool) -> Result:
    """Exact when this run is the only writer in scope; at least otherwise (see --allow-extra)."""
    if not exact:
        return _geq(name, got, want)
    return Result(
        name, "PASS" if got == want else "FAIL", f"found {got}, expected exactly {want}"
    )


def _eq(name: str, got: int, want: int | None) -> Result:
    if want is None:
        return Result(name, "SKIP", f"found {got}; expected count not given")
    return Result(
        name, "PASS" if got == want else "FAIL", f"found {got}, expected exactly {want}"
    )


def evaluate(
    b: Backends, e: Expectations, since: str, run_id: str, org_id: str
) -> list[Result]:
    since_ch = {"since": ch_datetime(since), "org": org_id}
    run = {"run_id": run_id, "org": org_id}
    results: list[Result] = []

    events = b.clickhouse_int(
        "SELECT count() FROM {db:Identifier}.gitai_events_raw FINAL "
        "WHERE org_id = {org:UUID} AND received_at >= {since:DateTime64(3, 'UTC')}",
        since_ch,
    )
    results.append(_count("git-ai events", events, e.events, e.exact))

    metrics = b.clickhouse_int(
        "SELECT count() FROM {db:Identifier}.otel_metrics_sum FINAL "
        "WHERE ResourceAttributes['gitai.org_id'] = {org:String} "
        "AND ResourceAttributes['loadtest.run_id'] = {run_id:String}",
        run,
    )
    logs = b.clickhouse_int(
        "SELECT count() FROM {db:Identifier}.otel_logs FINAL "
        "WHERE ResourceAttributes['gitai.org_id'] = {org:String} "
        "AND ResourceAttributes['loadtest.run_id'] = {run_id:String}",
        run,
    )
    # The run id is unique to this run, so this run is the only writer: exact.
    r = _count("otel records", metrics + logs, e.otel, True)
    results.append(
        Result(r.name, r.status, f"{r.detail} (metrics {metrics} + logs {logs})")
    )

    prom = b.collector_metrics()
    failed = {
        n: sum_metric(prom, n)
        for n in (
            "otelcol_exporter_send_failed_metric_points",
            "otelcol_exporter_send_failed_log_records",
        )
    }
    ok = all(v == 0 for v in failed.values())
    results.append(
        Result(
            "collector send failures",
            "PASS" if ok else "FAIL",
            ", ".join(f"{k}={v:g}" for k, v in failed.items()),
        )
    )

    parts = b.clickhouse_int(
        "SELECT max(c) FROM (SELECT count() AS c FROM system.parts "
        "WHERE active AND database = {db:String} GROUP BY table, partition)",
        {},
    )
    results.append(
        Result(
            "clickhouse parts",
            "PASS" if parts < MAX_ACTIVE_PARTS else "FAIL",
            f"max active parts per partition {parts}, limit below {MAX_ACTIVE_PARTS}",
        )
    )

    raw = (
        "SELECT count(*) FROM raw_batches "
        "WHERE org_id = %s::uuid AND kind = %s AND received_at >= %s"
    )
    results.append(
        _eq(
            "raw_batches metrics",
            b.postgres_int(raw, (org_id, "metrics", since)),
            e.metrics_requests,
        )
    )
    results.append(
        _eq(
            "raw_batches notes",
            b.postgres_int(raw, (org_id, "notes", since)),
            e.notes_requests,
        )
    )
    # At least: a note can gain a version from server reconcile, so extra rows are not a failure.
    versions = b.postgres_int(
        "SELECT count(*) FROM note_versions WHERE org_id = %s::uuid AND created_at >= %s",
        (org_id, since),
    )
    if e.notes is None:
        results.append(
            Result(
                "note_versions",
                "SKIP",
                f"found {versions}; expected note count not given",
            )
        )
    else:
        results.append(_geq("note_versions", versions, e.notes))
    return results


def wait_and_evaluate(
    b: Backends,
    e: Expectations,
    since: str,
    run_id: str,
    org_id: str,
    timeout: float = WAIT_SECONDS,
    interval: float = POLL_SECONDS,
    sleep: Callable[[float], None] = time.sleep,
    clock: Callable[[], float] = time.monotonic,
) -> list[Result]:
    """Re-run the checks until all pass or `timeout` seconds pass (inserts are asynchronous)."""
    deadline = clock() + timeout
    while True:
        results = evaluate(b, e, since, run_id, org_id)
        if exit_code(results) == 0 or clock() >= deadline:
            return results
        sleep(interval)


def exit_code(results: list[Result]) -> int:
    return 1 if any(r.status == "FAIL" for r in results) else 0


def render(results: list[Result]) -> str:
    width = max(len(r.name) for r in results)
    return "\n".join(f"{r.status:<5} {r.name:<{width}}  {r.detail}" for r in results)


class LiveBackends:
    """ClickHouse over its HTTP interface, Postgres through psycopg, the collector over HTTP."""

    def __init__(self, env: Mapping[str, str], collector_url: str) -> None:
        self.ch_url = env.get("CLICKHOUSE_URL", "http://localhost:8123")
        self.ch_user = env.get("CLICKHOUSE_USER", "gitai")
        self.ch_password = env.get("CLICKHOUSE_PASSWORD", "")
        self.ch_db = env.get("CLICKHOUSE_DB", "gitai")
        self.pg_dsn = env.get("MIGRATE_DATABASE_URL", "")
        self.collector_url = collector_url

    def clickhouse_int(self, sql: str, params: dict[str, str]) -> int:
        query = {f"param_{k}": v for k, v in params.items()}
        query["param_db"] = self.ch_db
        req = urllib.request.Request(
            f"{self.ch_url}/?{urllib.parse.urlencode(query)}",
            data=sql.encode(),
            headers={
                "X-ClickHouse-User": self.ch_user,
                "X-ClickHouse-Key": self.ch_password,
            },
        )
        with urllib.request.urlopen(req, timeout=60) as resp:
            return int(resp.read().decode().strip() or 0)

    def postgres_int(self, sql: str, params: tuple) -> int:
        import psycopg  # in the e2e dependency group; imported late so the pure checks need no driver

        if not self.pg_dsn:
            raise SystemExit("MIGRATE_DATABASE_URL is not set")
        with psycopg.connect(self.pg_dsn) as conn, conn.cursor() as cur:
            cur.execute(sql, params)
            row = cur.fetchone()
            return int(row[0]) if row else 0

    def collector_metrics(self) -> str:
        with urllib.request.urlopen(self.collector_url, timeout=30) as resp:
            return resp.read().decode()


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    ap = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    ap.add_argument(
        "--since", help="run start, RFC 3339 (default: started_at from --summary)"
    )
    ap.add_argument(
        "--org-id", required=True, help="UUID of the org the load ran against"
    )
    ap.add_argument(
        "--allow-extra",
        action="store_true",
        help="other writers share the org: event counts may exceed the sent count",
    )
    ap.add_argument(
        "--run-id", help="the k6 run id (the loadtest.run_id resource attribute)"
    )
    ap.add_argument("--expect-events", type=int, help="git-ai events sent")
    ap.add_argument("--expect-otel", type=int, help="OTel records sent")
    ap.add_argument("--expect-metrics-requests", type=int)
    ap.add_argument("--expect-notes-requests", type=int)
    ap.add_argument("--expect-notes", type=int, help="notes sent")
    ap.add_argument(
        "--summary",
        type=Path,
        help="k6 summary.json; fills every value not given as a flag",
    )
    ap.add_argument("--collector-metrics-url", default="http://localhost:8888/metrics")
    ap.add_argument(
        "--wait",
        type=float,
        default=WAIT_SECONDS,
        help="seconds to wait for async inserts (default 300)",
    )
    args = ap.parse_args(argv)
    summary = json.loads(args.summary.read_text()) if args.summary else {}
    args.run_id = args.run_id or summary.get("run_id")
    args.since = args.since or summary.get("started_at")
    if not args.since:
        ap.error("--since (or --summary with started_at) is required")
    return args


def _summary(args: argparse.Namespace) -> dict:
    return json.loads(args.summary.read_text()) if args.summary else {}


def expectations_from(args: argparse.Namespace) -> Expectations:
    s = _summary(args)

    def pick(flag: int | None, key: str) -> int | None:
        return flag if flag is not None else s.get(key)

    events, otel = (
        pick(args.expect_events, "events"),
        pick(args.expect_otel, "otel_records"),
    )
    if events is None or otel is None:
        raise SystemExit(
            "--expect-events and --expect-otel (or --summary) are required"
        )
    return Expectations(
        events=events,
        otel=otel,
        metrics_requests=pick(args.expect_metrics_requests, "metrics_requests"),
        notes_requests=pick(args.expect_notes_requests, "notes_requests"),
        notes=pick(args.expect_notes, "notes"),
        exact=not args.allow_extra,
    )


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    try:
        guard_prod(os.environ)
    except Refused as exc:
        print(exc, file=sys.stderr)
        return 2
    if not args.run_id:
        print("--run-id (or --summary with a run_id) is required", file=sys.stderr)
        return 2
    expected = expectations_from(args)
    backends = LiveBackends(os.environ, args.collector_metrics_url)
    results = wait_and_evaluate(
        backends,
        expected,
        args.since,
        args.run_id,
        args.org_id,
        timeout=args.wait,
    )
    print(render(results))
    return exit_code(results)


if __name__ == "__main__":
    sys.exit(main())

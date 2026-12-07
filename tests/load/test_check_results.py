"""Tests for tests/load/check_results.py with fake backends (T44: NFR-003, NFR-009, NFR-001 load evidence)."""

import json
import subprocess
import sys
from pathlib import Path

import pytest

LOAD = Path(__file__).resolve().parent
sys.path.insert(0, str(LOAD))

import check_results as cr

ORG = "01a24217-f64a-7199-aac3-e294333672ee"
SINCE = "2026-12-04T10:00:00Z"

PROM = """# HELP otelcol_exporter_send_failed_metric_points x
otelcol_exporter_send_failed_metric_points_total{exporter="clickhouse"} 0
otelcol_exporter_send_failed_log_records_total{exporter="clickhouse"} 0
otelcol_exporter_sent_log_records_total{exporter="clickhouse"} 12
"""


class FakeBackends:
    def __init__(self, **over: object) -> None:
        self.v = {
            "events": 100,
            "otel_metrics": 60,
            "otel_logs": 10,
            "parts": 12,
            "raw_metrics": 5,
            "raw_notes": 3,
            "note_versions": 30,
        }
        self.v.update(over)
        self.prom = over.get("prom", PROM)
        self.ch: list[tuple[str, dict[str, str]]] = []
        self.pg: list[tuple[str, tuple]] = []

    def clickhouse_int(self, sql: str, params: dict[str, str]) -> int:
        self.ch.append((sql, params))
        if "gitai_events_raw" in sql:
            return int(self.v["events"])
        if "otel_metrics_sum" in sql:
            return int(self.v["otel_metrics"])
        if "otel_logs" in sql:
            return int(self.v["otel_logs"])
        if "system.parts" in sql:
            return int(self.v["parts"])
        raise AssertionError(sql)

    def postgres_int(self, sql: str, params: tuple) -> int:
        self.pg.append((sql, params))
        if "note_versions" in sql:
            return int(self.v["note_versions"])
        return int(
            self.v["raw_metrics"] if "metrics" in params else self.v["raw_notes"]
        )

    def collector_metrics(self) -> str:
        return str(self.prom)


def expect(**over: object) -> cr.Expectations:
    base: dict[str, object] = {
        "events": 100,
        "otel": 70,
        "metrics_requests": 5,
        "notes_requests": 3,
        "notes": 30,
    }
    base.update(over)
    return cr.Expectations(**base)  # type: ignore[arg-type]


def evaluate(b: FakeBackends, e: cr.Expectations | None = None) -> list[cr.Result]:
    return cr.evaluate(b, e or expect(), SINCE, "run1", ORG)


def by_name(results: list[cr.Result]) -> dict[str, cr.Result]:
    return {r.name: r for r in results}


def test_all_pass() -> None:
    results = evaluate(FakeBackends())
    assert all(r.status == "PASS" for r in results), cr.render(results)
    assert cr.exit_code(results) == 0


def test_every_count_is_scoped_to_the_org() -> None:
    """NFR-003: ClickHouse and Postgres counts all carry the org id; ClickHouse counts use FINAL."""
    b = FakeBackends()
    evaluate(b)
    counts = [(sql, p) for sql, p in b.ch if "system.parts" not in sql]
    assert len(counts) == 3
    for sql, params in counts:
        assert params["org"] == ORG
        assert "FINAL" in sql
        assert "{org:" in sql
    assert any("gitai_events_raw" in sql for sql, _ in counts)
    assert any("otel_metrics_sum FINAL" in sql for sql, _ in counts)
    assert any("otel_logs FINAL" in sql for sql, _ in counts)
    assert len(b.pg) == 3
    for sql, params in b.pg:
        assert "org_id = %s::uuid" in sql
        assert params[0] == ORG


def test_events_must_match_exactly_by_default() -> None:
    r = by_name(evaluate(FakeBackends(events=99)))
    assert r["git-ai events"].status == "FAIL"
    assert "99" in r["git-ai events"].detail and "100" in r["git-ai events"].detail
    assert "exactly" in r["git-ai events"].detail
    over = by_name(evaluate(FakeBackends(events=101)))
    assert over["git-ai events"].status == "FAIL"


def test_allow_extra_accepts_more_events_but_not_fewer() -> None:
    e = expect(exact=False)
    assert (
        by_name(evaluate(FakeBackends(events=150), e))["git-ai events"].status == "PASS"
    )
    assert (
        by_name(evaluate(FakeBackends(events=99), e))["git-ai events"].status == "FAIL"
    )


def test_otel_records_exact_and_sum_metrics_and_logs() -> None:
    ok = by_name(evaluate(FakeBackends(otel_metrics=60, otel_logs=10)))
    assert ok["otel records"].status == "PASS"
    assert "metrics 60 + logs 10" in ok["otel records"].detail
    for logs in (9, 11):
        bad = by_name(evaluate(FakeBackends(otel_metrics=60, otel_logs=logs)))
        assert bad["otel records"].status == "FAIL"
    # even with --allow-extra the run-id scoped OTel count stays exact
    extra = by_name(evaluate(FakeBackends(otel_logs=11), expect(exact=False)))
    assert extra["otel records"].status == "FAIL"


def test_collector_send_failures_fail() -> None:
    prom = PROM.replace(
        'send_failed_log_records_total{exporter="clickhouse"} 0',
        'send_failed_log_records_total{exporter="clickhouse"} 4',
    )
    r = by_name(evaluate(FakeBackends(prom=prom)))
    assert r["collector send failures"].status == "FAIL"
    assert "4" in r["collector send failures"].detail


def test_collector_metric_names_without_total_suffix() -> None:
    text = (
        'otelcol_exporter_send_failed_metric_points{a="b"} 2\n'
        'otelcol_exporter_send_failed_metric_points{a="c"} 3\n'
    )
    assert cr.sum_metric(text, "otelcol_exporter_send_failed_metric_points") == 5.0
    assert (
        cr.sum_metric("other 1\n", "otelcol_exporter_send_failed_metric_points") == 0.0
    )


def test_parts_health_threshold() -> None:
    assert (
        by_name(evaluate(FakeBackends(parts=299)))["clickhouse parts"].status == "PASS"
    )
    assert (
        by_name(evaluate(FakeBackends(parts=300)))["clickhouse parts"].status == "FAIL"
    )


def test_archive_counts_must_equal_requests() -> None:
    assert (
        by_name(evaluate(FakeBackends(raw_metrics=4)))["raw_batches metrics"].status
        == "FAIL"
    )
    assert (
        by_name(evaluate(FakeBackends(raw_notes=4)))["raw_batches notes"].status
        == "FAIL"
    )
    assert (
        by_name(evaluate(FakeBackends(note_versions=29)))["note_versions"].status
        == "FAIL"
    )
    # at least, not exact: extra versions are fine
    assert (
        by_name(evaluate(FakeBackends(note_versions=40)))["note_versions"].status
        == "PASS"
    )


def test_unknown_expectations_are_skipped_visibly_not_passed() -> None:
    results = by_name(evaluate(FakeBackends(), cr.Expectations(events=100, otel=70)))
    assert results["raw_batches metrics"].status == "SKIP"
    assert "SKIP" in cr.render(list(results.values()))
    assert cr.exit_code(list(results.values())) == 0


def test_wait_polls_until_data_arrives() -> None:
    state = {"now": 0.0}
    backends = FakeBackends(events=0)

    def sleep(s: float) -> None:
        state["now"] += s
        if state["now"] >= 30:
            backends.v["events"] = 100

    results = cr.wait_and_evaluate(
        backends,
        expect(),
        SINCE,
        "r",
        ORG,
        timeout=300,
        interval=10,
        sleep=sleep,
        clock=lambda: state["now"],
    )
    assert cr.exit_code(results) == 0 and 30 <= state["now"] < 300


def test_wait_gives_up_after_timeout() -> None:
    state = {"now": 0.0}

    def sleep(s: float) -> None:
        state["now"] += s

    results = cr.wait_and_evaluate(
        FakeBackends(events=1),
        expect(),
        SINCE,
        "r",
        ORG,
        timeout=60,
        interval=20,
        sleep=sleep,
        clock=lambda: state["now"],
    )
    assert cr.exit_code(results) == 1 and state["now"] >= 60


@pytest.mark.parametrize("var", ["BASE_URL", "CLICKHOUSE_URL", "MIGRATE_DATABASE_URL"])
def test_refuses_production_host(var: str) -> None:
    """The load test never runs against production: the host is checked in every URL it uses."""
    value = {
        "BASE_URL": "https://gitai.example.com/api",
        "CLICKHOUSE_URL": "http://gitai.example.com:8123",
        "MIGRATE_DATABASE_URL": "postgres://u:p@gitai.example.com:5432/gitai",
    }[var]
    with pytest.raises(cr.Refused, match=var):
        cr.guard_prod({var: value, "PROD_HOST": "gitai.example.com"})
    cr.guard_prod(
        {var: value.replace("gitai", "staging"), "PROD_HOST": "gitai.example.com"}
    )
    cr.guard_prod({var: value})  # no PROD_HOST set: nothing to compare


def cli(*extra: str, env: dict[str, str]) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        [
            sys.executable,
            str(LOAD / "check_results.py"),
            "--since",
            SINCE,
            "--run-id",
            "x",
            "--expect-events",
            "1",
            "--expect-otel",
            "1",
            *extra,
        ],
        env={"PATH": "/usr/bin:/bin", **env},
        capture_output=True,
        text=True,
        check=False,
    )


def test_cli_exits_2_for_prod_host() -> None:
    r = cli(
        "--org-id",
        ORG,
        env={
            "MIGRATE_DATABASE_URL": "postgres://prod.example.com/x",
            "PROD_HOST": "prod.example.com",
        },
    )
    assert r.returncode == 2 and "refusing" in r.stderr.lower()


def test_cli_requires_org_id() -> None:
    r = cli(env={})
    assert r.returncode == 2 and "--org-id" in r.stderr


def test_summary_file_supplies_expectations(tmp_path: Path) -> None:
    s = tmp_path / "summary.json"
    s.write_text(
        json.dumps(
            {
                "run_id": "abc",
                "events": 7,
                "otel_records": 9,
                "metrics_requests": 2,
                "notes_requests": 1,
                "notes": 10,
            }
        )
    )
    args = cr.parse_args(["--since", SINCE, "--org-id", ORG, "--summary", str(s)])
    e = cr.expectations_from(args)
    assert (e.events, e.otel, e.metrics_requests, e.notes_requests, e.notes) == (
        7,
        9,
        2,
        1,
        10,
    )
    assert e.exact is True
    assert args.run_id == "abc"
    args = cr.parse_args(
        [
            "--since",
            SINCE,
            "--org-id",
            ORG,
            "--summary",
            str(s),
            "--run-id",
            "mine",
            "--expect-events",
            "8",
            "--allow-extra",
        ]
    )
    e = cr.expectations_from(args)
    assert e.events == 8 and args.run_id == "mine" and e.exact is False


def test_since_to_clickhouse_datetime() -> None:
    assert cr.ch_datetime("2026-12-04T10:00:00.123+01:00") == "2026-12-04 09:00:00.123"
    assert cr.ch_datetime("2026-12-04T10:00:00Z") == "2026-12-04 10:00:00.000"


def test_since_and_run_id_default_from_summary(tmp_path: Path) -> None:
    s = tmp_path / "summary.json"
    s.write_text(
        json.dumps(
            {
                "run_id": "abc",
                "started_at": "2026-12-04T10:00:00.000Z",
                "events": 1,
                "otel_records": 1,
            }
        )
    )
    args = cr.parse_args(["--org-id", ORG, "--summary", str(s)])
    assert args.since == "2026-12-04T10:00:00.000Z" and args.run_id == "abc"
    with pytest.raises(SystemExit):
        cr.parse_args(["--org-id", ORG])

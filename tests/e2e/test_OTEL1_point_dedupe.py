"""OTEL1: per-data-point de-duplication of the OTel data (docs/questions/T18-q3.md, migrations 1806 to 1809).

Requirement IDs: OTL-012, OTL-014 (the key keeps the replay idempotent).
Every gitai.otel_* and Claude Code fact table is a ReplacingMergeTree keyed on a point key computed inside ClickHouse, so a resend
that the collector batches differently is stored twice until a merge and counted once by `FINAL`. These tests read with FINAL (the
reading rule for Cube/T35); the unmerged identical re-post test of T18 still reads without it.
"""

import copy
import json
import uuid

import pytest
from test_T18_otel import (
    MODE,
    SESSION_IDS,
    auth_headers,
    load,
    post,
    run_job,
)

pytestmark = pytest.mark.skipif(
    MODE == "oidc", reason="needs T19: OTel JWTs for oidc mode"
)

TOKENS = 1200  # input tokens of the claude-code-session fixture
COST = 0.0123 + 0.0042


def fixture(sid):
    return load("claude-code-session.jsonl", {SESSION_IDS[0]: sid})


def fact_totals(ch_query, sid):
    return ch_query(
        "SELECT sum(cost_usd) AS cost, sum(input_tokens) AS i, sum(output_tokens) AS o FROM gitai.fact_cc_cost FINAL "
        "WHERE session_id = {s:String}",
        {"s": sid},
    )[0]


def point_count(ch_query, sid, metric="claude_code.cost.usage"):
    return ch_query(
        "SELECT count() AS n FROM gitai.otel_metrics_sum FINAL WHERE Attributes['session.id'] = {s:String} AND MetricName = {m:String}",
        {"s": sid, "m": metric},
    )[0]["n"]


def raw_point_count(ch_query, sid, metric="claude_code.cost.usage"):
    return ch_query(
        "SELECT count() AS n FROM gitai.otel_metrics_sum WHERE Attributes['session.id'] = {s:String} AND MetricName = {m:String}",
        {"s": sid, "m": metric},
    )[0]["n"]


def arrived(ch_query, wait_for, sid, tokens=TOKENS):
    wait_for(
        lambda: fact_totals(ch_query, sid)["i"] == tokens,
        timeout=60,
        message="rows did not arrive",
    )


def reordered(node):
    """The same data with every list reversed: metrics, data points, attributes, log records."""
    if isinstance(node, dict):
        return {k: reordered(v) for k, v in node.items()}
    if isinstance(node, list):
        return [reordered(v) for v in reversed(node)]
    return node


def with_extra_cost_point(requests):
    out = copy.deepcopy(requests)
    for signal, body in out:
        if signal != "metrics":
            continue
        for rm in body["resourceMetrics"]:
            for sm in rm["scopeMetrics"]:
                for metric in sm["metrics"]:
                    if metric["name"] == "claude_code.cost.usage":
                        extra = copy.deepcopy(metric["sum"]["dataPoints"][-1])
                        extra["startTimeUnixNano"] = extra["timeUnixNano"]
                        extra["timeUnixNano"] = str(
                            int(extra["timeUnixNano"]) + 60 * 10**9
                        )
                        extra["asDouble"] = 0.5
                        metric["sum"]["dataPoints"].append(extra)
    return out


def test_OTEL1_retry_batched_differently_counts_once(ch_query, wait_for):  # OTL-012
    sid, other = str(uuid.uuid4()), str(uuid.uuid4())
    x = fixture(sid)
    post(x + fixture(other))  # X merged with another request into one batch
    arrived(ch_query, wait_for, sid)
    first = fact_totals(ch_query, sid)
    assert point_count(ch_query, sid) == 2
    third = str(uuid.uuid4())
    post(
        fixture(third) + x
    )  # the retry, merged with a different request: a different insert block
    arrived(ch_query, wait_for, third)
    assert fact_totals(ch_query, sid) == first
    assert point_count(ch_query, sid) == 2
    # the stored rows are not merged yet, so without FINAL the duplicate is visible: that is why readers use FINAL
    assert raw_point_count(ch_query, sid) >= 2


def test_OTEL1_resend_with_extra_point_adds_only_the_new_point(
    ch_query, wait_for
):  # OTL-012
    sid = str(uuid.uuid4())
    x = fixture(sid)
    post(x)
    arrived(ch_query, wait_for, sid)
    post(with_extra_cost_point(x))
    wait_for(
        lambda: abs(float(fact_totals(ch_query, sid)["cost"]) - (COST + 0.5)) < 0.0001,
        timeout=60,
        message="the extra point did not arrive",
    )
    totals = fact_totals(ch_query, sid)
    assert totals["i"] == TOKENS  # tokens were in the resend and are not counted twice
    assert (
        point_count(ch_query, sid) == 3
    )  # two cumulative-style points at different times are not duplicates


def test_OTEL1_reordered_resend_counts_once(ch_query, wait_for):  # OTL-012
    sid, other = str(uuid.uuid4()), str(uuid.uuid4())
    x = fixture(sid)
    post(x)
    arrived(ch_query, wait_for, sid)
    first = fact_totals(ch_query, sid)
    post(fixture(other) + [(signal, reordered(body)) for signal, body in x])
    arrived(ch_query, wait_for, other)
    assert fact_totals(ch_query, sid) == first
    assert point_count(ch_query, sid) == 2
    logs = "SELECT count() AS n FROM gitai.otel_logs FINAL WHERE LogAttributes['session.id'] = {s:String}"
    assert ch_query(logs, {"s": sid})[0]["n"] == 2  # the fixture has two log records


@pytest.mark.skipif(MODE == "shared", reason="shared mode has no per-person subject")
def test_OTEL1_identical_points_of_two_people_both_count(
    ch_query, wait_for
):  # OTL-012, OTL-003
    sid = str(uuid.uuid4())
    x = fixture(sid)
    post(x, auth_headers(subject="alice@example.com"))
    post(x, auth_headers(subject="bob@example.com"))
    wait_for(
        lambda: fact_totals(ch_query, sid)["i"] == 2 * TOKENS,
        timeout=60,
        message="both people's rows did not arrive",
    )
    assert point_count(ch_query, sid) == 4
    subjects = ch_query(
        "SELECT DISTINCT Attributes['gitai.auth.subject'] AS s FROM gitai.otel_metrics_sum FINAL "
        "WHERE Attributes['session.id'] = {s:String} ORDER BY s",
        {"s": sid},
    )
    assert [r["s"] for r in subjects] == ["alice@example.com", "bob@example.com"]


@pytest.mark.skipif(MODE == "shared", reason="shared mode stamps ORG_ID only")
def test_OTEL1_identical_points_of_two_orgs_both_count(ch_query, wait_for):  # OTL-012
    sid = str(uuid.uuid4())
    other_org = str(uuid.uuid4())
    x = fixture(sid)
    post(x, auth_headers(subject="alice@example.com"))
    post(x, auth_headers(subject="alice@example.com", org=other_org))
    wait_for(
        lambda: fact_totals(ch_query, sid)["i"] == 2 * TOKENS,
        timeout=60,
        message="both orgs' rows did not arrive",
    )
    orgs = ch_query(
        "SELECT count(DISTINCT org_id) AS n FROM gitai.fact_cc_cost FINAL WHERE session_id = {s:String}",
        {"s": sid},
    )
    assert orgs[0]["n"] == 2


def test_OTEL1_replayed_quarantine_is_deduplicated(
    ch_query, pg_query, wait_for
):  # OTL-014
    """The same codex request quarantined twice, then replayed twice: one copy in gitai.otel_* (the replay's own markers do not enter the key)."""
    svc = f"codex-{uuid.uuid4().hex[:8]}"
    codex = load("codex-cli-session.jsonl", {"codex-cli": svc})

    def quarantined(n):
        return (
            ch_query(
                "SELECT count() AS n FROM otel_quarantine.otel_logs WHERE ServiceName = {s:String}",
                {"s": svc},
            )[0]["n"]
            == n
        )

    post(codex)
    wait_for(lambda: quarantined(1), timeout=60, message="first copy did not arrive")
    post(codex)
    wait_for(lambda: quarantined(2), timeout=60, message="second copy did not arrive")
    wait_for(
        lambda: ch_query(
            "SELECT count() > 0 AND max(IngestedAt) < now64(3) - toIntervalSecond(20) AS old FROM otel_quarantine.otel_logs WHERE ServiceName = {s:String}",
            {"s": svc},
        )[0]["old"],
        timeout=90,
        message="quarantined rows too young",
    )
    allow = {
        "resource": ["service.name"],
        "logs": ["event.name"],
        "metrics": [],
        "traces": [],
        "keep_log_body": False,
    }
    pg_query(
        "INSERT INTO otel_sources (service_name, status, allow_list, first_seen_at, onboarded_at) VALUES (%s, 'onboarded', %s::jsonb, now(), now()) ON CONFLICT (service_name) DO UPDATE SET status = 'onboarded', allow_list = EXCLUDED.allow_list, onboarded_at = now() RETURNING service_name",
        (svc, json.dumps(allow)),
    )
    final = (
        "SELECT count() AS n FROM gitai.otel_logs FINAL WHERE ServiceName = {s:String}"
    )
    sums = "SELECT count() AS n FROM gitai.otel_metrics_sum FINAL WHERE ServiceName = {s:String}"
    status = run_job(
        pg_query, wait_for, "otel_quarantine_replay", {"service_name": svc}
    )
    assert status["status"] == "done"
    assert ch_query(final, {"s": svc})[0]["n"] == 1
    assert ch_query(sums, {"s": svc})[0]["n"] == 1
    # a third copy is quarantined later and replayed by a second job: still one point
    post(codex)
    wait_for(lambda: quarantined(1), timeout=60, message="third copy did not arrive")
    wait_for(
        lambda: ch_query(
            "SELECT max(IngestedAt) < now64(3) - toIntervalSecond(20) AS old FROM otel_quarantine.otel_logs WHERE ServiceName = {s:String}",
            {"s": svc},
        )[0]["old"],
        timeout=90,
        message="third copy too young",
    )
    status = run_job(
        pg_query, wait_for, "otel_quarantine_replay", {"service_name": svc}
    )
    assert status["status"] == "done"
    assert ch_query(final, {"s": svc})[0]["n"] == 1
    assert ch_query(sums, {"s": svc})[0]["n"] == 1


# ---- the real Claude Code 2.1.331 recording (docs/otel-recording-findings.md) ------------------------------------------------------------

REAL = [
    ("metrics", "claude-code-2.1.331-metrics.jsonl"),
    ("logs", "claude-code-2.1.331-logs.jsonl"),
    ("traces", "claude-code-2.1.331-traces.jsonl"),
]
OTEL_TABLES = {
    "otel_metrics_sum": "Attributes",
    "otel_logs": "LogAttributes",
    "otel_traces": "SpanAttributes",
}


def real_text(name):
    from test_T18_otel import FIXTURES

    return (FIXTURES / "real" / name).read_text()


def real_requests(session_map):
    """The recording as (signal, body): session ids replaced by fresh ones, every time moved to now (the 90-day TTL)."""
    import time

    from test_T18_otel import _times, shifted

    texts = {}
    for signal, name in REAL:
        text = real_text(name)
        for old, new in session_map.items():
            text = text.replace(old, new)
        texts[signal] = [json.loads(line) for line in text.splitlines() if line.strip()]
    nodes = [n for requests in texts.values() for n in requests]
    first = min(int(t) for t in _times(nodes))
    offset = time.time_ns() - first - 60 * 10**9
    return [(s, shifted(r, offset)) for s, rs in texts.items() for r in rs]


def real_session_ids():
    import re

    ids = set()
    for _, name in REAL:
        ids |= set(
            re.findall(
                r'"session\.id","value":\{"stringValue":"([^"]+)"', real_text(name)
            )
        )
    return sorted(ids)


def sql_array(values):
    return "[" + ",".join("'" + v + "'" for v in values) + "]"


def real_counts(ch_query, sessions):
    counts = {}
    for table, attrs in OTEL_TABLES.items():
        counts[table] = ch_query(
            f"SELECT count() AS n FROM gitai.{table} FINAL WHERE {attrs}['session.id'] IN {{s:Array(String)}}",
            {"s": sql_array(sessions)},
        )[0]["n"]
    for table in ("fact_cc_cost", "fact_active_time", "fact_edit_decisions"):
        counts[table] = ch_query(
            f"SELECT count() AS n FROM gitai.{table} FINAL WHERE session_id IN {{s:Array(String)}}",
            {"s": sql_array(sessions)},
        )[0]["n"]
    return counts


def stable_counts(ch_query, wait_for, sessions):
    """The FINAL counts once they are non-zero and unchanged across two reads 8 s apart (the batch timeout is 5 s)."""
    import time

    last = {}

    def settled():
        nonlocal last
        now = real_counts(ch_query, sessions)
        done = now == last and now["otel_metrics_sum"] > 0 and now["otel_logs"] > 0
        last = now
        if not done:
            time.sleep(8)
        return now if done else None

    return wait_for(settled, timeout=120, message="counts did not settle")


def test_OTEL1_real_recording_posted_twice_counts_once(ch_query, wait_for):  # OTL-012
    sessions = real_session_ids()
    assert sessions
    ours = {s: str(uuid.uuid4()) for s in sessions}
    others = {s: str(uuid.uuid4()) for s in sessions}
    mine = real_requests(ours)
    post(mine)
    first = stable_counts(ch_query, wait_for, list(ours.values()))
    assert first["otel_traces"] > 0
    post(
        real_requests(others)
    )  # other requests in between: the next insert block differs
    post(mine)
    other_counts = stable_counts(ch_query, wait_for, list(others.values()))
    assert stable_counts(ch_query, wait_for, list(ours.values())) == first
    assert other_counts["otel_metrics_sum"] == first["otel_metrics_sum"]

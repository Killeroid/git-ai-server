"""T18 content boundary (review T18-R1 to R4): what may reach gitai.* and what may not.

Requirement IDs: OTL-007, OTL-008, OTL-009, OTL-012, OTL-014, ORG-014, OTL-003.
(OTL-016, trace export only for a pilot group, is the managed-settings template of T20, not the collector.)
A marked string is placed in every OTLP location that can hold text, and no column of any gitai.otel_* or fact table may contain it.
"""

import json
import time
import uuid

import httpx
import pytest
from test_T18_otel import (
    COLLECTOR,
    DEFAULT_ORG,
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

OTEL_TABLES = (
    "otel_logs",
    "otel_traces",
    "otel_metrics_sum",
    "otel_metrics_gauge",
    "otel_metrics_histogram",
    "otel_metrics_exponential_histogram",
    "otel_metrics_summary",
)
FACT_TABLES = (
    "fact_edit_decisions",
    "fact_cc_cost",
    "fact_active_time",
    "fact_cc_api_errors",
)
TRACE_ID = "0102030405060708090a0b0c0d0e0f10"
SPAN_ID = "0102030405060708"
MIN_AGE_SECONDS = 20  # the replay leaves rows younger than its cutoff margin (15 s)


def sattr(key, value):
    return {"key": key, "value": {"stringValue": value}}


def maximal(marker, service, session):
    """One metrics, one logs and one traces request with `marker` in every location OTLP has for text."""
    now = str(time.time_ns())
    schema = "https://x.example/" + marker
    scope = {
        "name": marker,
        "version": marker,
        "attributes": [sattr("scopekey_" + marker, marker)],
    }
    resource = {
        "attributes": [
            sattr("service.name", service),
            sattr("reskey_" + marker, marker),
            sattr("host.name", marker),
            sattr("gitai.auth.subject", marker),
        ]
    }
    exemplar = {
        "filteredAttributes": [sattr("exkey_" + marker, marker)],
        "timeUnixNano": now,
        "asDouble": 1.0,
        "spanId": SPAN_ID,
        "traceId": TRACE_ID,
    }
    attrs = [
        sattr("session.id", session),
        sattr("type", "input"),
        sattr("dpkey_" + marker, marker),
        sattr("gitai.org_id", marker),
    ]

    def point(**extra):
        return {
            "attributes": attrs,
            "startTimeUnixNano": now,
            "timeUnixNano": now,
            "exemplars": [exemplar],
            **extra,
        }

    def metric(name, **body):
        return {"name": name, "description": marker, "unit": marker, **body}

    sum_body = {"aggregationTemporality": 1, "isMonotonic": True}
    named = (
        "codex.tokens"
        if not service.startswith("claude")
        else "claude_code.token.usage"
    )
    prefix = "codex.test" if not service.startswith("claude") else "claude_code.test"
    metrics = [
        metric(named, sum={**sum_body, "dataPoints": [point(asDouble=3.0)]}),
        metric(prefix + ".gauge", gauge={"dataPoints": [point(asDouble=3.0)]}),
        metric(
            prefix + ".hist",
            histogram={
                "aggregationTemporality": 1,
                "dataPoints": [
                    point(
                        count="2",
                        sum=3.0,
                        bucketCounts=["1", "1"],
                        explicitBounds=[1.0],
                    )
                ],
            },
        ),
        metric(
            prefix + ".exphist",
            exponentialHistogram={
                "aggregationTemporality": 1,
                "dataPoints": [
                    point(
                        count="2",
                        sum=3.0,
                        scale=0,
                        zeroCount="0",
                        positive={"offset": 0, "bucketCounts": ["2"]},
                    )
                ],
            },
        ),
        metric(
            prefix + ".summary",
            summary={
                "dataPoints": [
                    point(
                        count="2",
                        sum=3.0,
                        quantileValues=[{"quantile": 0.5, "value": 1.0}],
                    )
                ]
            },
        ),
        # a metric whose own name is the marked string
        metric(marker, sum={**sum_body, "dataPoints": [point(asDouble=1.0)]}),
    ]
    metrics_req = {
        "resourceMetrics": [
            {
                "resource": resource,
                "schemaUrl": schema,
                "scopeMetrics": [
                    {"scope": scope, "schemaUrl": schema, "metrics": metrics}
                ],
            }
        ]
    }
    record = {
        "timeUnixNano": now,
        "observedTimeUnixNano": now,
        "severityText": marker,
        "severityNumber": 9,
        "body": {"stringValue": marker},
        "traceId": TRACE_ID,
        "spanId": SPAN_ID,
        "attributes": [
            sattr("event.name", "api_error"),
            sattr("session.id", session),
            sattr("error", "free text with spaces " + marker),
            sattr("prompt", marker),
            sattr("logkey_" + marker, marker),
        ],
    }
    logs_req = {
        "resourceLogs": [
            {
                "resource": resource,
                "schemaUrl": schema,
                "scopeLogs": [
                    {"scope": scope, "schemaUrl": schema, "logRecords": [record]}
                ],
            }
        ]
    }
    span = {
        "traceId": TRACE_ID,
        "spanId": SPAN_ID,
        "parentSpanId": "1112131415161718",
        "traceState": "k=" + marker,
        "name": marker,
        "kind": 2,
        "startTimeUnixNano": now,
        "endTimeUnixNano": now,
        "attributes": [
            sattr("session.id", session),
            sattr("spankey_" + marker, marker),
        ],
        "events": [
            {
                "timeUnixNano": now,
                "name": marker,
                "attributes": [sattr("evkey_" + marker, marker)],
            }
        ],
        "links": [
            {
                "traceId": TRACE_ID,
                "spanId": SPAN_ID,
                "traceState": "k=" + marker,
                "attributes": [sattr("lnkey_" + marker, marker)],
            }
        ],
        "status": {"message": marker, "code": 2},
    }
    traces_req = {
        "resourceSpans": [
            {
                "resource": resource,
                "schemaUrl": schema,
                "scopeSpans": [{"scope": scope, "schemaUrl": schema, "spans": [span]}],
            }
        ]
    }
    return [("metrics", metrics_req), ("logs", logs_req), ("traces", traces_req)]


def tables_containing(ch_query, db, tables, marker):
    """Tables of `db` in which `marker` appears in any column (each row is rendered whole through tuple(*))."""
    found = []
    for t in tables:
        sql = f"SELECT count() AS n FROM {db}.{t} WHERE position(toString(tuple(*)), {{m:String}}) > 0"
        if ch_query(sql, {"m": marker})[0]["n"] > 0:
            found.append(t)
    return found


SESSION_COLUMN = (
    ("otel_metrics_sum", "Attributes"),
    ("otel_logs", "LogAttributes"),
    ("otel_traces", "SpanAttributes"),
)


def test_T18_no_content_in_any_column(ch_query, wait_for):  # OTL-009
    marker = "R18LEAK_" + uuid.uuid4().hex
    session = str(uuid.uuid4())
    control = "ctl-" + uuid.uuid4().hex[:8]
    post(maximal(marker, "claude-code", session))
    # a control: the same payload from an unknown tool lands unfiltered in quarantine, so the scan can find a marker
    post(maximal(marker, control, session))
    wait_for(
        lambda: all(
            ch_query(
                f"SELECT count() AS n FROM gitai.{t} WHERE {col}['session.id'] = {{s:String}}",
                {"s": session},
            )[0]["n"]
            > 0
            for t, col in SESSION_COLUMN
        ),
        timeout=60,
        message="claude-code rows did not arrive",
    )
    wait_for(
        lambda: (
            len(
                tables_containing(
                    ch_query,
                    "otel_quarantine",
                    ("otel_logs", "otel_metrics_sum", "otel_traces"),
                    marker,
                )
            )
            == 3
        ),
        timeout=60,
        message="control rows did not reach quarantine",
    )
    assert tables_containing(ch_query, "gitai", OTEL_TABLES + FACT_TABLES, marker) == []
    errors = ch_query(
        "SELECT LogAttributes['error'] AS e FROM gitai.otel_logs WHERE LogAttributes['session.id'] = {s:String}",
        {"s": session},
    )
    assert errors == [{"e": "other"}]  # the free-text error was classified, not copied
    for table in OTEL_TABLES[
        2:
    ]:  # the scrub is not a black hole: the legitimate points of every metric table arrived
        sql = f"SELECT count() AS n FROM gitai.{table} WHERE Attributes['session.id'] = {{s:String}}"
        assert ch_query(sql, {"s": session})[0]["n"] >= 1, table


def test_T18_replay_scrubs_every_location(
    ch_query, pg_query, wait_for
):  # OTL-009, OTL-014
    marker = "R18RP_" + uuid.uuid4().hex
    session = str(uuid.uuid4())
    service = "codex-" + uuid.uuid4().hex[:8]
    post(maximal(marker, service, session))

    def old_enough():
        for table in ("otel_logs", "otel_metrics_sum", "otel_traces"):
            sql = (
                f"SELECT count() AS n, max(IngestedAt) < now64(3) - toIntervalSecond({MIN_AGE_SECONDS}) AS old "
                f"FROM otel_quarantine.{table} WHERE ServiceName = {{s:String}}"
            )
            row = ch_query(sql, {"s": service})[0]
            if row["n"] == 0 or not row["old"]:
                return False
        return True

    wait_for(
        old_enough,
        timeout=90,
        message="quarantined rows did not arrive or are too young",
    )
    allow = {
        "resource": ["service.name"],
        "metrics": ["session.id"],
        "logs": ["session.id"],
        "traces": ["session.id"],
        "keep_log_body": False,
    }
    pg_query(
        "INSERT INTO otel_sources (service_name, status, allow_list, first_seen_at, onboarded_at) "
        "VALUES (%s, 'onboarded', %s::jsonb, now(), now()) ON CONFLICT (service_name) DO UPDATE SET status = 'onboarded', allow_list = EXCLUDED.allow_list, onboarded_at = now() RETURNING service_name",
        (service, json.dumps(allow)),
    )
    assert (
        run_job(
            pg_query, wait_for, "otel_quarantine_replay", {"service_name": service}
        )["status"]
        == "done"
    )
    for table in ("otel_logs", "otel_metrics_sum", "otel_traces"):
        sql = f"SELECT count() AS n FROM otel_quarantine.{table} WHERE ServiceName = {{s:String}}"
        assert ch_query(sql, {"s": service})[0]["n"] == 0, table
        assert (
            ch_query(
                f"SELECT count() AS n FROM gitai.{table} WHERE ServiceName = {{s:String}}",
                {"s": service},
            )[0]["n"]
            > 0
        )
    assert tables_containing(ch_query, "gitai", OTEL_TABLES + FACT_TABLES, marker) == []
    # what the allow-list permits survived
    row = ch_query(
        "SELECT LogAttributes AS la, Body, SeverityText FROM gitai.otel_logs WHERE ServiceName = {s:String}",
        {"s": service},
    )[0]
    assert row["la"]["session.id"] == session
    assert row["Body"] == "" and row["SeverityText"] == ""
    assert not any(k.startswith("gitai.") for k in row["la"]) or set(row["la"]) <= {
        "session.id",
        "gitai.auth.subject",
    }


def inject(requests, resource=None, datapoint=None):
    """Adds attributes to every resource, and to every sum data point and log record, of the fixture requests."""
    out = json.loads(json.dumps(requests))
    for _, body in out:
        for res in body.get("resourceMetrics", []) + body.get("resourceLogs", []):
            for key, value in (resource or {}).items():
                res["resource"]["attributes"].append(sattr(key, value))
            for scope in res.get("scopeMetrics", []) + res.get("scopeLogs", []):
                for m in scope.get("metrics", []):
                    for dp in m["sum"]["dataPoints"]:
                        dp["attributes"] += [
                            sattr(k, v) for k, v in (datapoint or {}).items()
                        ]
                for rec in scope.get("logRecords", []):
                    rec["attributes"] += [
                        sattr(k, v) for k, v in (datapoint or {}).items()
                    ]
    return out


@pytest.mark.skipif(
    MODE != "proxy",
    reason="the proxy overlay deletes forged stamps; other modes stamp ORG_ID",
)
def test_T18_forged_org_is_not_trusted(ch_query, wait_for):  # ORG-014, OTL-007
    forged_org = str(uuid.uuid4())
    forged, header_wins, control = (str(uuid.uuid4()) for _ in range(3))
    no_org = auth_headers()
    del no_org["X-Gitai-Org-Id"]
    # a forged resource gitai.org_id and no org header: the record must not reach gitai.*
    base = load("claude-code-session.jsonl", {SESSION_IDS[0]: forged})
    post(inject(base, {"gitai.org_id": forged_org}), no_org)
    # a forged org plus the real header: the header wins
    base = load("claude-code-session.jsonl", {SESSION_IDS[0]: header_wins})
    post(inject(base, {"gitai.org_id": forged_org}))
    post(load("claude-code-session.jsonl", {SESSION_IDS[0]: control}))
    wait_for(
        lambda: all(
            ch_query(
                "SELECT count() AS n FROM gitai.fact_edit_decisions WHERE session_id = {s:String}",
                {"s": s},
            )[0]["n"]
            == 2
            for s in (header_wins, control)
        ),
        timeout=60,
        message="rows did not arrive",
    )
    for table, col in (
        ("otel_metrics_sum", "Attributes"),
        ("otel_logs", "LogAttributes"),
    ):
        sql = f"SELECT count() AS n FROM gitai.{table} WHERE {col}['session.id'] = {{s:String}}"
        assert ch_query(sql, {"s": forged})[0]["n"] == 0
    for table in FACT_TABLES:
        sql = f"SELECT count() AS n FROM gitai.{table} WHERE session_id = {{s:String}}"
        assert ch_query(sql, {"s": forged})[0]["n"] == 0
    sql = "SELECT DISTINCT toString(org_id) AS o FROM gitai.fact_edit_decisions WHERE session_id = {s:String}"
    assert ch_query(sql, {"s": header_wins}) == [{"o": DEFAULT_ORG}]
    assert (
        ch_query(
            "SELECT count() AS n FROM gitai.fact_edit_decisions WHERE org_id = {o:UUID}",
            {"o": forged_org},
        )[0]["n"]
        == 0
    )


@pytest.mark.skipif(
    MODE != "proxy", reason="identity comes from X-Gitai-Subject (proxy mode)"
)
def test_T18_forged_subject_is_not_trusted(ch_query, wait_for):  # OTL-003
    forged, overridden = str(uuid.uuid4()), str(uuid.uuid4())
    forged_attr = {"gitai.auth.subject": "mallory@example.com"}
    # no subject header: the forged gitai.auth.subject is neither the identity nor stored
    post(
        inject(
            load("claude-code-session.jsonl", {SESSION_IDS[0]: forged}),
            None,
            forged_attr,
        )
    )
    # with a subject header the header wins
    post(
        inject(
            load("claude-code-session.jsonl", {SESSION_IDS[0]: overridden}),
            None,
            forged_attr,
        ),
        auth_headers(subject="alice@example.com"),
    )
    sql = "SELECT DISTINCT email FROM gitai.fact_edit_decisions WHERE session_id = {s:String}"
    wait_for(
        lambda: ch_query(sql, {"s": forged}) and ch_query(sql, {"s": overridden}),
        timeout=60,
        message="no rows",
    )
    assert ch_query(sql, {"s": forged}) == [{"email": "dev1@example.com"}]
    assert ch_query(sql, {"s": overridden}) == [{"email": "alice@example.com"}]
    stored = ch_query(
        "SELECT DISTINCT Attributes['gitai.auth.subject'] AS s FROM gitai.otel_metrics_sum "
        "WHERE Attributes['session.id'] = {s:String}",
        {"s": forged},
    )
    assert stored == [{"s": ""}]


def exporter_sent_points():
    url = COLLECTOR.rsplit(":", 1)[0] + ":8888/metrics"
    text = httpx.get(url, timeout=10, trust_env=False).text
    return sum(
        float(line.rsplit(" ", 1)[1])
        for line in text.splitlines()
        if line.startswith("otelcol_exporter_sent_metric_points")
        and 'exporter="clickhouse"' in line
    )


def test_T18_unmerged_identical_repost_counts_once(ch_query, wait_for):  # OTL-012
    sid = str(uuid.uuid4())
    requests = load("claude-code-session.jsonl", {SESSION_IDS[0]: sid})
    totals = (
        "SELECT sum(cost_usd) AS cost, sum(input_tokens) AS i, "
        "(SELECT sum(count) FROM gitai.fact_edit_decisions WHERE session_id = {s:String}) AS edits "
        "FROM gitai.fact_cc_cost WHERE session_id = {s:String}"
    )
    before = exporter_sent_points()
    post(requests)
    wait_for(
        lambda: ch_query(totals, {"s": sid})[0]["i"] == 1200,
        timeout=60,
        message="first post did not arrive",
    )
    first = ch_query(totals, {"s": sid})[0]
    sent = exporter_sent_points()
    assert sent > before
    post(
        requests
    )  # the very same request, a batch of its own (the batch timeout is 5 s)
    wait_for(
        lambda: exporter_sent_points() > sent,
        timeout=60,
        message="second post was not exported",
    )
    assert ch_query(totals, {"s": sid})[0] == first


def test_T18_content_fixture_is_stripped_from_every_column(
    ch_query, wait_for
):  # OTL-009
    """The recorded-style fixture with prompt, tool input, response and body text: no FAKE- string in any column."""
    sid = str(uuid.uuid4())
    post(load("claude-code-with-content.jsonl", {SESSION_IDS[1]: sid}))
    wait_for(
        lambda: (
            ch_query(
                "SELECT count() AS n FROM gitai.otel_logs WHERE LogAttributes['session.id'] = {s:String}",
                {"s": sid},
            )[0]["n"]
            == 2
        ),
        timeout=60,
        message="logs did not arrive",
    )
    assert (
        tables_containing(ch_query, "gitai", OTEL_TABLES + FACT_TABLES, "FAKE-") == []
    )


HOSTILE_VALUES = {
    "space": "two words",
    "newline": "line1\nline2",
    "json": '{"a": 1}',
    "non_ascii": "caf\u00e9",
    "megabyte": "a" * (1024 * 1024),
}


@pytest.mark.parametrize("kind", list(HOSTILE_VALUES))
def test_T18_hostile_allowlisted_values_are_dropped(
    kind, ch_query, wait_for
):  # OTL-009
    sid = str(uuid.uuid4())
    value = HOSTILE_VALUES[kind]
    post(
        inject(
            load("claude-code-session.jsonl", {SESSION_IDS[0]: sid}),
            None,
            {"effort": value},  # OTEL2: app.version is no attribute of the real client
        )
    )
    wait_for(
        lambda: (
            ch_query(
                "SELECT count() AS n FROM gitai.fact_edit_decisions WHERE session_id = {s:String}",
                {"s": sid},
            )[0]["n"]
            == 2
        ),
        timeout=60,
        message="rows did not arrive",
    )
    for table, col in (
        ("otel_metrics_sum", "Attributes"),
        ("otel_logs", "LogAttributes"),
    ):
        sql = f"SELECT DISTINCT {col}['effort'] AS v FROM gitai.{table} WHERE {col}['session.id'] = {{s:String}}"
        # the fixture has no effort of its own; the hostile value never reaches the table
        assert {r["v"] for r in ch_query(sql, {"s": sid})} == {""}, (
            kind,
            table,
        )


@pytest.mark.skipif(MODE != "proxy", reason="the org header exists only in proxy mode")
@pytest.mark.parametrize("org_header", [None, "", "not-a-uuid", "0000-0000"])
def test_T18_missing_or_invalid_org_is_dropped(
    org_header, ch_query, wait_for
):  # ORG-014, OTL-007
    dropped, control = str(uuid.uuid4()), str(uuid.uuid4())
    headers = auth_headers()
    if org_header is None:
        del headers["X-Gitai-Org-Id"]
    else:
        headers["X-Gitai-Org-Id"] = org_header
    post(load("claude-code-session.jsonl", {SESSION_IDS[0]: dropped}), headers)
    post(load("claude-code-session.jsonl", {SESSION_IDS[0]: control}))
    wait_for(
        lambda: (
            ch_query(
                "SELECT count() AS n FROM gitai.fact_edit_decisions WHERE session_id = {s:String}",
                {"s": control},
            )[0]["n"]
            == 2
        ),
        timeout=60,
        message="control rows did not arrive",
    )
    for table, col in (
        ("otel_metrics_sum", "Attributes"),
        ("otel_logs", "LogAttributes"),
    ):
        sql = f"SELECT count() AS n FROM gitai.{table} WHERE {col}['session.id'] = {{s:String}}"
        assert ch_query(sql, {"s": dropped})[0]["n"] == 0, table
    for table in FACT_TABLES:
        sql = f"SELECT count() AS n FROM gitai.{table} WHERE session_id = {{s:String}}"
        assert ch_query(sql, {"s": dropped})[0]["n"] == 0, table

"""OTEL2: the OTel pipeline against the real Claude Code 2.1.331 recording (docs/otel-recording-findings.md).

Requirement IDs: OTL-008, OTL-009, OTL-012, OTL-017 (session.id is the Claude session id), OTL-004 (user.email on every signal).
The recording is posted with every content flag off (the literal <REDACTED> in the content attributes) and on (the full text, here
`FAKE-TEXT-*` or planted sentinels): no content text, no <REDACTED> literal and no account identifier may appear in any column of any
gitai.* table. Facts are tied to the session, never to a repository (the recording has none). The pure file checks at the top need no stack.
"""

import json
import re
import time
import uuid

import pytest
import yaml
from test_OTEL1_point_dedupe import (
    REAL,
    real_requests,
    real_session_ids,
    real_text,
    stable_counts,
)
from test_T18_allowlist import DIR, MIGRATIONS, statements
from test_T18_content import FACT_TABLES, tables_containing
from test_T18_content import OTEL_TABLES as ALL_OTEL_TABLES
from test_T18_otel import DEFAULT_ORG, MODE, post

pytestmark = pytest.mark.skipif(
    MODE == "oidc", reason="needs T19: OTel JWTs for oidc mode"
)

SIGNAL_KEY = {"metrics": "metrics", "logs": "logs", "traces": "traces"}
# Account identifiers and content attributes of the recording: never allow-listed, never stored (09 section 7 privacy rules).
FORBIDDEN_KEYS = [
    "prompt",
    "prompt_text",
    "response",
    "user_prompt",
    "tool_input",
    "tool_parameters",
    "organization.id",
    "user.account_uuid",
    "user.account_id",
    "user.id",
    "anthropic.plan",
    "anthropic.seat_type",
    "anthropic.provider",
    "anthropic.custom_base_url",
    "terminal.type",
    "plugin.name",
    "plugin_id_hash",
    "message.uuid",
    "app.version",
    "vcs.repository.url.full",
]
# Allow-listed attributes the recording does not contain, with the reason (a documented UNCONFIRMED, never silently kept).
UNCONFIRMED = {
    "metrics": {
        "speed": "findings item 3 lists it for metrics, but no data point of the scrubbed recording carries it (only the api_request log and the llm_request span do); it is a series dimension in the frozen PointKey list",
    },
    "logs": {
        "status_code": "api_error did not occur in the recording (T18-q1, findings item 7)",
        "error": "api_error did not occur in the recording (T18-q1, findings item 7)",
        "attempt": "api_error did not occur in the recording (T18-q1, findings item 7)",
    },
}
STAMPED = {
    "gitai.auth.subject",
    "gitai.org_id",
}  # added by the collector, never sent by a client


def attrs_of(items):
    return {a["key"]: next(iter(a["value"].values())) for a in items or []}


def walk(signal):
    """(kind, attributes) for every resource, data point, log record and span of the real recording of `signal`."""
    top = {
        "metrics": "resourceMetrics",
        "logs": "resourceLogs",
        "traces": "resourceSpans",
    }
    scope = {"metrics": "scopeMetrics", "logs": "scopeLogs", "traces": "scopeSpans"}
    leaf = {"metrics": "metrics", "logs": "logRecords", "traces": "spans"}
    name = dict(REAL)[signal]
    for line in real_text(name).splitlines():
        for rs in json.loads(line)[top[signal]]:
            yield "resource", attrs_of(rs["resource"].get("attributes")), rs
            for sc in rs[scope[signal]]:
                for item in sc[leaf[signal]]:
                    if signal == "metrics":
                        kind = next(
                            k for k in ("sum", "gauge", "histogram") if k in item
                        )
                        for dp in item[kind]["dataPoints"]:
                            yield "point", attrs_of(dp.get("attributes")), (item, dp)
                    else:
                        yield "point", attrs_of(item.get("attributes")), item


def recorded_keys(signal, kind):
    return {k for kd, a, _ in walk(signal) if kd == kind for k in a}


# ---- pure file checks ---------------------------------------------------------------------------------------------------------------------


def test_OTEL2_allowlist_names_exist_in_the_real_recording():  # OTL-008
    allow = json.loads((DIR / "allowlist.json").read_text())
    resource_keys = {k for s in REAL for k in recorded_keys(s[0], "resource")}
    assert set(allow["resource"]) - STAMPED <= resource_keys
    for signal in ("metrics", "logs", "traces"):
        seen = recorded_keys(signal, "point")
        missing = set(allow[signal]) - seen - STAMPED
        assert missing <= set(UNCONFIRMED.get(signal, {})), (signal, sorted(missing))


def test_OTEL2_no_content_or_account_attribute_is_allowlisted():  # OTL-009
    allow = json.loads((DIR / "allowlist.json").read_text())
    every = {k for key in ("resource", "metrics", "logs", "traces") for k in allow[key]}
    assert not every & set(FORBIDDEN_KEYS), sorted(every & set(FORBIDDEN_KEYS))


def test_OTEL2_fact_views_read_metric_names_that_the_client_sends():  # OTL-012
    sent = {
        item["name"]
        for _, _, (item, _dp) in (w for w in walk("metrics") if w[0] == "point")
    }
    for file in ("1802_otel_fact_mvs.sql",):
        names = set(
            re.findall(
                r"MetricName = '(claude_code\.[a-z_.]+)'",
                (MIGRATIONS / file).read_text(),
            )
        )
        assert names and names <= sent, (file, sorted(names - sent))
    assert sent >= {
        "claude_code.session.count",
        "claude_code.token.usage",
        "claude_code.cost.usage",
        "claude_code.active_time.total",
        "claude_code.code_edit_tool.decision",
    }
    # lines_of_code is sent but no metric in docs/07-metrics.md needs it, so no fact view reads it (docs/handoffs/OTEL2.md)
    assert "claude_code.lines_of_code.count" in sent
    assert "lines_of_code" not in (MIGRATIONS / "1802_otel_fact_mvs.sql").read_text()


def test_OTEL2_log_names_are_unprefixed_and_the_error_event_matches_both():  # OTL-012
    events = {a.get("event.name") for kd, a, _ in walk("logs") if kd == "point"}
    assert {
        "api_request",
        "tool_result",
        "tool_decision",
        "user_prompt",
        "assistant_response",
    } <= events
    assert not {e for e in events if e.startswith("claude_code.")}
    view = (MIGRATIONS / "1802_otel_fact_mvs.sql").read_text()
    assert (
        "'api_error', 'claude_code.api_error'" in view
    )  # unconfirmed: both spellings stay


def test_OTEL2_noise_filter_in_the_collector_equals_the_scrub_view():  # OTL-009
    cfg = yaml.safe_load((DIR / "config.yaml").read_text())
    condition = cfg["processors"]["filter/claude_noise"]["logs"]["log_record"][0]
    collector = re.search(r'IsMatch\(attributes\["event.name"\], "(.*)"\)', condition)
    view = re.search(
        r"NOT match\(LogAttributes\['event.name'\], '(.*?)'\)",
        (MIGRATIONS / "1811_otel_real_names_scrub.sql").read_text(),
    )
    assert collector and view and collector.group(1) == view.group(1)
    pattern = re.compile(collector.group(1))
    events = {a.get("event.name") for kd, a, _ in walk("logs") if kd == "point"}
    dropped = {e for e in events if pattern.match(e)}
    assert dropped == {
        "hook_execution_start",
        "hook_execution_complete",
        "hook_registered",
        "plugin_loaded",
        "mcp_server_connection",
        "managed_settings_resolved",
    }
    assert not any(
        pattern.match(e)
        for e in (
            "api_request",
            "api_error",
            "claude_code.api_error",
            "tool_result",
            "tool_decision",
        )
    )
    pipeline = cfg["service"]["pipelines"]["logs/claude_code"]["processors"]
    assert (
        pipeline.index("transform/claude_allowlist")
        < pipeline.index("filter/claude_noise")
        < pipeline.index("transform/claude_identity")
    )


def test_OTEL2_service_version_is_a_kept_resource_attribute_and_in_every_scrub_view():  # OTL-008
    allow = json.loads((DIR / "allowlist.json").read_text())
    assert "service.version" in allow["resource"]
    proc = yaml.safe_load((DIR / "config.yaml").read_text())["processors"][
        "transform/claude_allowlist"
    ]
    for signal in ("metric", "log", "trace"):
        assert "service.version" in statements(proc, signal, "resource")[0]
    text = (MIGRATIONS / "1811_otel_real_names_scrub.sql").read_text()
    assert text.count("'service.name', 'service.version', 'gitai.org_id'") == 7


# ---- the stack ----------------------------------------------------------------------------------------------------------------------------


def needles():
    """Values of every account and content attribute of the recording (and the markers of the as-recorded text)."""
    found = set()
    for signal, _ in REAL:
        for kd, a, _ in walk(signal):
            for key in FORBIDDEN_KEYS:
                v = a.get(key)
                if isinstance(v, str) and len(v) > 5 and v not in ("<REDACTED>",):
                    found.add(v)
    return sorted(found | {"<REDACTED>", "FAKE-TEXT-", "user_FAKE"})


def plant(requests, marker):
    """The flags-on variant: every `FAKE-TEXT-` becomes `marker`, and marker text is added to every location that can hold text."""
    out = json.loads(json.dumps(requests).replace("FAKE-TEXT-", marker + "-"))

    def text(key):
        return {"key": key, "value": {"stringValue": marker + "-planted-" + key}}

    for signal, body in out:
        for rs in (
            body.get("resourceMetrics", [])
            + body.get("resourceLogs", [])
            + body.get("resourceSpans", [])
        ):
            rs["resource"]["attributes"] += [text("prompt"), text("tool_input")]
            for sc in (
                rs.get("scopeMetrics", [])
                + rs.get("scopeLogs", [])
                + rs.get("scopeSpans", [])
            ):
                sc["scope"] = {"name": marker + "-scope", "version": marker}
                for m in sc.get("metrics", []):
                    for kind in ("sum", "gauge"):
                        for dp in m.get(kind, {}).get("dataPoints", []):
                            dp["attributes"] += [text("prompt"), text("tool_content")]
                for rec in sc.get("logRecords", []):
                    rec["attributes"] += [text("tool_input"), text("tool_parameters")]
                    rec["body"] = {"stringValue": marker + "-body"}
                for span in sc.get("spans", []):
                    span["name"] = marker + "-span"
                    span["attributes"] += [text("user_prompt"), text("tool_content")]
    return out


def fixture_sessions():
    return real_session_ids()


@pytest.mark.parametrize("variant", ["as_recorded", "planted_markers"])
def test_OTEL2_no_content_or_account_identifier_in_any_column(
    variant, ch_query, wait_for
):  # OTL-009
    sessions = fixture_sessions()
    ours = {s: str(uuid.uuid4()) for s in sessions}
    requests = real_requests(ours)
    marker = "OTEL2LEAK" + uuid.uuid4().hex
    if variant == "planted_markers":
        requests = plant(requests, marker)
    post(requests)
    counts = stable_counts(ch_query, wait_for, list(ours.values()))
    assert (
        counts["otel_traces"] > 0 and counts["fact_cc_cost"] > 0
    )  # the scrub is not a black hole
    wanted = needles() + ([marker] if variant == "planted_markers" else [])
    for needle in wanted:
        assert (
            tables_containing(ch_query, "gitai", ALL_OTEL_TABLES + FACT_TABLES, needle)
            == []
        ), needle
    # the allow-listed non-content attributes did arrive (real names)
    stored = ch_query(
        "SELECT DISTINCT arrayJoin(mapKeys(LogAttributes)) AS k FROM gitai.otel_logs FINAL "
        "WHERE LogAttributes['session.id'] IN {s:Array(String)}",
        {"s": "[" + ",".join("'" + v + "'" for v in ours.values()) + "]"},
    )
    keys = {r["k"] for r in stored}
    assert {
        "event.sequence",
        "cost_usd_micros",
        "ttft_ms",
        "effort",
        "query_source",
        "tool_use_id",
    } <= keys
    assert not keys & set(FORBIDDEN_KEYS)
    noise = ch_query(
        "SELECT count() AS n FROM gitai.otel_logs FINAL WHERE LogAttributes['session.id'] IN {s:Array(String)} "
        "AND match(LogAttributes['event.name'], '^(hook_|plugin_|mcp_server_connection|managed_settings_resolved)')",
        {"s": "[" + ",".join("'" + v + "'" for v in ours.values()) + "]"},
    )
    assert noise[0]["n"] == 0
    versions = ch_query(
        "SELECT DISTINCT ResourceAttributes['service.version'] AS v FROM gitai.otel_metrics_sum FINAL "
        "WHERE Attributes['session.id'] IN {s:Array(String)}",
        {"s": "[" + ",".join("'" + v + "'" for v in ours.values()) + "]"},
    )
    assert versions == [{"v": "2.1.331"}]


def expected_facts(session):
    """What the fixture itself says one session adds up to (the data points are deltas)."""
    tokens, active, edits, cost = {}, {}, 0, 0.0
    for kd, a, payload in walk("metrics"):
        if kd != "point" or a.get("session.id") != session:
            continue
        item, dp = payload
        value = float(dp.get("asDouble", dp.get("asInt", 0)))
        name = item["name"]
        if name == "claude_code.token.usage":
            tokens[a["type"]] = tokens.get(a["type"], 0) + value
        elif name == "claude_code.cost.usage":
            cost += value
        elif name == "claude_code.active_time.total":
            active[a["type"]] = active.get(a["type"], 0) + value
        elif name == "claude_code.code_edit_tool.decision":
            edits += value
    return tokens, cost, active, edits


def fact_values(ch_query, sid):
    cost = ch_query(
        "SELECT sum(input_tokens) AS i, sum(output_tokens) AS o, sum(cache_read_tokens) AS cr, sum(cache_creation_tokens) AS cc, "
        "sum(cost_usd) AS cost, groupUniqArray(repo_url) AS repos, groupUniqArray(email) AS emails, groupUniqArray(org_id) AS orgs "
        "FROM gitai.fact_cc_cost FINAL WHERE session_id = {s:String}",
        {"s": sid},
    )[0]
    active = {
        r["type"]: r["s"]
        for r in ch_query(
            "SELECT type, sum(seconds) AS s FROM gitai.fact_active_time FINAL WHERE session_id = {s:String} GROUP BY type",
            {"s": sid},
        )
    }
    edit = ch_query(
        "SELECT sum(count) AS n, groupUniqArray(repo_url) AS repos, groupUniqArray(tool_name) AS tools FROM gitai.fact_edit_decisions FINAL "
        "WHERE session_id = {s:String}",
        {"s": sid},
    )[0]
    return cost, active, edit


def test_OTEL2_facts_are_correct_tied_to_the_session_and_have_no_repo(
    ch_query, wait_for
):  # OTL-012, OTL-017, 07 M30 M41
    sessions = fixture_sessions()
    ours = {s: str(uuid.uuid4()) for s in sessions}
    mine = real_requests(ours)
    post(mine)
    stable_counts(ch_query, wait_for, list(ours.values()))
    first = {}
    for original, sid in ours.items():
        tokens, cost, active, edits = expected_facts(original)
        got_cost, got_active, got_edit = fact_values(ch_query, sid)
        assert got_cost["i"] == tokens.get("input", 0), original
        assert got_cost["o"] == tokens.get("output", 0), original
        assert got_cost["cr"] == tokens.get("cacheRead", 0), original
        assert got_cost["cc"] == tokens.get("cacheCreation", 0), original
        assert abs(float(got_cost["cost"]) - cost) < 1e-6, original
        assert {k: float(v) for k, v in got_active.items()} == pytest.approx(active)
        assert got_edit["n"] == edits, original
        # a session without edit decisions has no fact row at all, so the list may be empty; no row ever has a repo
        assert got_cost["repos"] == [""] and set(got_edit["repos"]) <= {""}
        assert got_cost["emails"] == ["dev1@example.com"]
        assert got_cost["orgs"] == [DEFAULT_ORG]
        first[sid] = (got_cost, got_active, got_edit)
    assert any(c["i"] > 0 and c["cost"] > 0 for c, _, _ in first.values())
    # per-point de-duplication: the same recording posted again (with other requests in between) changes no fact
    others = {s: str(uuid.uuid4()) for s in sessions}
    post(real_requests(others))
    post(mine)
    time.sleep(8)
    stable_counts(ch_query, wait_for, list(ours.values()))
    for sid in ours.values():
        assert fact_values(ch_query, sid) == first[sid]

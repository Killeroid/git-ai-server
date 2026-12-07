"""T18: OTel Collector pipeline (docs/tasks/T18-otel-pipeline.md "Tests to write").

Requirement IDs: ORG-014, OTL-001, OTL-002, OTL-007, OTL-008, OTL-009, OTL-010, OTL-011, OTL-012, OTL-013, OTL-014,
OTL-015, OTL-017, IDN-003.

The runner posts OTLP-JSON straight to the collector (`otel-collector:4318`), so these tests run in the default `proxy` mode
(the api's OTLP proxy is T19) and in `shared` mode; `oidc` mode needs T19's tokens and is skipped. Fixtures are synthetic
(tests/fixtures/otel/NAMES.md); timestamps are moved to now so the 90-day TTL never removes them, and session ids and service
names are made unique per test.
"""

import json
import os
import uuid
from pathlib import Path

import httpx
import pytest

FIXTURES = (
    Path("/fixtures/otel")
    if Path("/fixtures/otel").is_dir()
    else Path(__file__).resolve().parents[1] / "fixtures" / "otel"
)
COLLECTOR = os.environ.get("E2E_OTEL_COLLECTOR_URL", "http://otel-collector:4318")
MODE = os.environ.get("OTEL_AUTHENTICATOR", "proxy")
DEFAULT_ORG = os.environ.get("ORG_ID", "01920000-0000-7000-8000-000000000001")
SESSION_IDS = (
    "0b9f4c2e-6d1a-4f3b-9c55-2a7e1d8b3f10",
    "7c1d2e3f-4a5b-4c6d-8e9f-0a1b2c3d4e5f",
)

pytestmark = pytest.mark.skipif(
    MODE == "oidc", reason="needs T19: OTel JWTs for oidc mode"
)


def client():
    return httpx.Client(trust_env=False, timeout=15)


def auth_headers(subject=None, org=None):
    """Headers the active mode accepts: proxy token plus the identity the api would add, or the shared token."""
    if MODE == "shared":
        return {"Authorization": f"Bearer {os.environ['OTEL_SHARED_TOKEN']}"}
    headers = {
        "Authorization": f"Bearer {os.environ['OTEL_PROXY_TOKEN']}",
        "X-Gitai-Org-Id": org or DEFAULT_ORG,
    }
    if subject:
        headers["X-Gitai-Subject"] = subject
    return headers


def shifted(node, offset_ns):
    """Moves every *UnixNano field by `offset_ns` (strings, as OTLP-JSON has them)."""
    if isinstance(node, dict):
        return {
            k: str(int(v) + offset_ns)
            if k.endswith("UnixNano") and isinstance(v, str)
            else shifted(v, offset_ns)
            for k, v in node.items()
        }
    if isinstance(node, list):
        return [shifted(v, offset_ns) for v in node]
    return node


def load(name, replace=None, now_ns=None):
    """The fixture's requests as (signal, body) with times moved to now and `replace` applied to the text."""
    import time

    now_ns = now_ns or time.time_ns()
    text = (FIXTURES / name).read_text()
    for old, new in (replace or {}).items():
        text = text.replace(old, new)
    requests = [json.loads(line) for line in text.splitlines() if line.strip()]
    first = min(int(t) for t in _times(requests))
    offset = now_ns - first - 60 * 10**9
    return [
        ("metrics" if "resourceMetrics" in r else "logs", shifted(r, offset))
        for r in requests
    ]


def _times(node):
    if isinstance(node, dict):
        for k, v in node.items():
            if k == "timeUnixNano":
                yield v
            else:
                yield from _times(v)
    elif isinstance(node, list):
        for v in node:
            yield from _times(v)


def post(requests, headers=None, expect=200):
    with client() as c:
        for signal, body in requests:
            r = c.post(
                f"{COLLECTOR}/v1/{signal}",
                json=body,
                headers=headers if headers is not None else auth_headers(),
            )
            assert r.status_code == expect, (signal, r.status_code, r.text[:300])


def unique_session(name_session):
    return {name_session: str(uuid.uuid4())}


def ch_exec(sql, params=None, user=None, password=None):
    query = {f"param_{k}": v for k, v in (params or {}).items()}
    r = httpx.post(
        os.environ["CLICKHOUSE_URL"],
        params=query,
        content=sql.encode(),
        auth=(
            user or os.environ["CLICKHOUSE_USER"],
            password or os.environ["CLICKHOUSE_PASSWORD"],
        ),
        timeout=30,
        trust_env=False,
    )
    return r


def run_job(pg_query, wait_for, kind, payload):
    job_id = pg_query(
        "INSERT INTO jobs (id, org_id, kind, payload, status) VALUES (gen_random_uuid(), NULL, %s, %s::jsonb, 'queued') RETURNING id",
        (kind, json.dumps(payload)),
    )[0]["id"]
    row = wait_for(
        lambda: next(
            (
                r
                for r in pg_query(
                    "SELECT status, last_error FROM jobs WHERE id = %s", (job_id,)
                )
                if r["status"] in ("done", "failed")
            ),
            None,
        ),
        timeout=90,
        message=f"{kind} did not finish",
    )
    return row


def only_service(service):
    return {"codex-cli": service}


# ---- Claude Code lands in the main tables ------------------------------------------------------------------------


def test_T18_claude_code_metrics_land(
    ch_query, wait_for
):  # OTL-001, OTL-002, OTL-008, OTL-012
    sid = str(uuid.uuid4())
    post(load("claude-code-session.jsonl", {SESSION_IDS[0]: sid}))
    wait_for(
        lambda: (
            ch_query(
                "SELECT count() AS n FROM gitai.fact_edit_decisions WHERE session_id = {s:String}",
                {"s": sid},
            )[0]["n"]
            == 2
        ),
        timeout=40,
        message="edit decisions did not arrive",
    )
    rows = ch_query(
        "SELECT decision, sum(count) AS n FROM gitai.fact_edit_decisions WHERE session_id = {s:String} GROUP BY decision ORDER BY decision",
        {"s": sid},
    )
    assert [(r["decision"], r["n"]) for r in rows] == [("accept", 1), ("reject", 1)]
    sample = ch_query(
        "SELECT tool, tool_name, source, language, repo_url, person_id FROM gitai.fact_edit_decisions WHERE session_id = {s:String} AND decision = 'accept'",
        {"s": sid},
    )[0]
    assert (
        sample
        == {
            "tool": "claude_code",
            "tool_name": "Edit",
            "source": "config",
            "language": "TypeScript",
            "repo_url": "",  # OTEL2: the real client sends no repository; facts reach a repo through session_id only
            "person_id": None,
        }
    )
    assert (
        ch_query(
            "SELECT count() AS n FROM gitai.otel_metrics_sum WHERE ServiceName = 'claude-code' AND Attributes['session.id'] = {s:String}",
            {"s": sid},
        )[0]["n"]
        != 0
    )


def test_T18_cost_and_tokens(ch_query, wait_for):  # OTL-012
    sid = str(uuid.uuid4())
    post(load("claude-code-session.jsonl", {SESSION_IDS[0]: sid}))
    sql = (
        "SELECT sum(cost_usd) AS cost, sum(input_tokens) AS i, sum(output_tokens) AS o, sum(cache_read_tokens) AS cr, "
        "sum(cache_creation_tokens) AS cc FROM gitai.fact_cc_cost WHERE session_id = {s:String}"
    )
    wait_for(
        lambda: ch_query(sql, {"s": sid})[0]["i"] == 1200,
        timeout=40,
        message="cost rows did not arrive",
    )
    row = ch_query(sql, {"s": sid})[0]
    assert abs(float(row["cost"]) - (0.0123 + 0.0042)) < 0.0001
    assert (row["i"], row["o"], row["cr"], row["cc"]) == (1200, 340, 800, 100)
    active = ch_query(
        "SELECT type, sum(seconds) AS s FROM gitai.fact_active_time WHERE session_id = {s:String} GROUP BY type ORDER BY type",
        {"s": sid},
    )
    assert [(r["type"], float(r["s"])) for r in active] == [
        ("cli", 30.0),
        ("user", 12.5),
    ]


def test_T18_api_error_projected(ch_query, wait_for):  # OTL-012
    sid = str(uuid.uuid4())
    post(load("claude-code-session.jsonl", {SESSION_IDS[0]: sid}))
    sql = "SELECT model, status, error, attempt FROM gitai.fact_cc_api_errors WHERE session_id = {s:String}"
    wait_for(
        lambda: ch_query(sql, {"s": sid}),
        timeout=40,
        message="api error row did not arrive",
    )
    assert ch_query(sql, {"s": sid}) == [
        {
            "model": "claude-sonnet-4-5",
            "status": "529",
            "error": "overloaded_error",
            "attempt": 2,
        }
    ]


# ---- Other tools go to quarantine only ---------------------------------------------------------------------------


def test_T18_unknown_tool_quarantined(ch_query, wait_for):  # OTL-008
    svc = f"codex-{uuid.uuid4().hex[:8]}"
    post(load("codex-cli-session.jsonl", only_service(svc)))
    wait_for(
        lambda: (
            ch_query(
                "SELECT count() AS n FROM otel_quarantine.otel_logs WHERE ServiceName = {s:String}",
                {"s": svc},
            )[0]["n"]
            == 1
        ),
        timeout=40,
        message="quarantine row did not arrive",
    )
    row = ch_query(
        "SELECT LogAttributes AS la, Body FROM otel_quarantine.otel_logs WHERE ServiceName = {s:String}",
        {"s": svc},
    )[0]
    assert row["la"]["prompt"] == "FAKE-CODEX-PROMPT"  # unfiltered
    assert row["Body"] == "codex.user_prompt"
    assert (
        ch_query(
            "SELECT count() AS n FROM gitai.otel_logs WHERE ServiceName = {s:String}",
            {"s": svc},
        )[0]["n"]
        == 0
    )
    assert (
        ch_query(
            "SELECT count() AS n FROM gitai.otel_metrics_sum WHERE ServiceName = {s:String}",
            {"s": svc},
        )[0]["n"]
        == 0
    )
    wait_for(
        lambda: (
            ch_query(
                "SELECT count() AS n FROM otel_quarantine.otel_metrics_sum WHERE ServiceName = {s:String}",
                {"s": svc},
            )[0]["n"]
            == 1
        ),
        timeout=40,
        message="quarantined metric did not arrive",
    )
    for table in (
        "fact_edit_decisions",
        "fact_cc_cost",
        "fact_active_time",
        "fact_cc_api_errors",
    ):
        assert (
            ch_query(
                f"SELECT count() AS n FROM gitai.{table} WHERE email = 'dev2@example.com'"
            )[0]["n"]
            == 0
        )


def test_T18_no_token_rejected(ch_query):  # OTL-002
    sid = str(uuid.uuid4())
    requests = load("claude-code-session.jsonl", {SESSION_IDS[0]: sid})
    with client() as c:
        for signal, body in requests:
            assert c.post(f"{COLLECTOR}/v1/{signal}", json=body).status_code == 401
            assert (
                c.post(
                    f"{COLLECTOR}/v1/{signal}",
                    json=body,
                    headers={"Authorization": "Bearer wrong"},
                ).status_code
                == 401
            )
    assert (
        ch_query(
            "SELECT count() AS n FROM gitai.otel_metrics_sum WHERE Attributes['session.id'] = {s:String}",
            {"s": sid},
        )[0]["n"]
        == 0
    )


# ---- Identity and org stamping -----------------------------------------------------------------------------------


@pytest.mark.skipif(
    MODE != "proxy",
    reason="identity comes from X-Gitai-Subject (proxy mode); shared tokens carry none",
)
def test_T18_identity_stamped(ch_query, wait_for):  # OTL-003, IDN-003
    sid_a, sid_b = str(uuid.uuid4()), str(uuid.uuid4())
    # the payload says dev1@example.com; the authenticated subject says alice
    post(
        load("claude-code-session.jsonl", {SESSION_IDS[0]: sid_a}),
        auth_headers(subject="alice@example.com"),
    )
    post(
        load("claude-code-session.jsonl", {SESSION_IDS[0]: sid_b}),
        auth_headers(subject=None),
    )
    sql = "SELECT DISTINCT email FROM gitai.fact_edit_decisions WHERE session_id = {s:String}"
    wait_for(
        lambda: ch_query(sql, {"s": sid_a}) and ch_query(sql, {"s": sid_b}),
        timeout=40,
        message="rows did not arrive",
    )
    assert ch_query(sql, {"s": sid_a}) == [{"email": "alice@example.com"}]
    assert ch_query(sql, {"s": sid_b}) == [
        {"email": "dev1@example.com"}
    ]  # no subject: the client value stays (shared-token case)


@pytest.mark.skipif(MODE == "shared", reason="shared mode stamps ORG_ID only")
def test_T18_org_from_proxy_header(ch_query, wait_for):  # ORG-014
    sid = str(uuid.uuid4())
    other = str(uuid.uuid4())
    post(
        load("claude-code-session.jsonl", {SESSION_IDS[0]: sid}),
        auth_headers(org=other),
    )
    wait_for(
        lambda: (
            ch_query(
                "SELECT count() AS n FROM gitai.fact_edit_decisions WHERE session_id = {s:String}",
                {"s": sid},
            )[0]["n"]
            == 2
        ),
        timeout=40,
        message="rows did not arrive",
    )
    orgs = ch_query(
        "SELECT DISTINCT toString(org_id) AS o FROM gitai.fact_edit_decisions WHERE session_id = {s:String}",
        {"s": sid},
    )
    assert orgs == [{"o": other}]
    raw = ch_query(
        "SELECT DISTINCT ResourceAttributes['gitai.org_id'] AS o FROM gitai.otel_metrics_sum WHERE Attributes['session.id'] = {s:String}",
        {"s": sid},
    )
    assert raw == [{"o": other}]


def test_T18_org_stamped(ch_query, wait_for):  # OTL-007
    sid = str(uuid.uuid4())
    post(load("claude-code-session.jsonl", {SESSION_IDS[0]: sid}))
    wait_for(
        lambda: (
            ch_query(
                "SELECT count() AS n FROM gitai.fact_cc_cost WHERE session_id = {s:String}",
                {"s": sid},
            )[0]["n"]
            != 0
        ),
        timeout=40,
        message="rows did not arrive",
    )
    for table in ("fact_edit_decisions", "fact_cc_cost", "fact_active_time"):
        orgs = ch_query(
            f"SELECT DISTINCT toString(org_id) AS o FROM gitai.{table} WHERE session_id = {{s:String}}",
            {"s": sid},
        )
        assert orgs == [{"o": DEFAULT_ORG}], table


# ---- Discovery and replay ----------------------------------------------------------------------------------------


def test_T18_discovery_creates_pending(
    ch_query, pg_query, wait_for
):  # OTL-013, OTL-015
    svc = f"codex-{uuid.uuid4().hex[:8]}"
    post(load("codex-cli-session.jsonl", only_service(svc)))
    wait_for(
        lambda: (
            ch_query(
                "SELECT count() AS n FROM otel_quarantine.otel_logs WHERE ServiceName = {s:String}",
                {"s": svc},
            )[0]["n"]
            == 1
        ),
        timeout=40,
        message="quarantine row did not arrive",
    )
    assert run_job(pg_query, wait_for, "otel_source_discovery", {})["status"] == "done"
    sources = {
        r["service_name"]: r
        for r in pg_query(
            "SELECT service_name, status, cost_source FROM otel_sources WHERE service_name = ANY(%s)",
            (["claude-code", svc],),
        )
    }
    assert sources[svc]["status"] == "pending"
    assert sources["claude-code"]["status"] == "onboarded"
    assert sources["claude-code"]["cost_source"] == "otel"
    again = pg_query(
        "SELECT count(*) AS n FROM otel_sources WHERE service_name = %s", (svc,)
    )
    assert run_job(pg_query, wait_for, "otel_source_discovery", {})["status"] == "done"
    assert (
        pg_query(
            "SELECT count(*) AS n FROM otel_sources WHERE service_name = %s", (svc,)
        )
        == again
    )


def test_T18_replay_moves_and_filters_and_is_idempotent(
    ch_query, pg_query, wait_for
):  # OTL-014
    svc = f"codex-{uuid.uuid4().hex[:8]}"
    post(load("codex-cli-session.jsonl", only_service(svc)))
    wait_for(
        lambda: (
            ch_query(
                "SELECT count() AS n FROM otel_quarantine.otel_logs WHERE ServiceName = {s:String}",
                {"s": svc},
            )[0]["n"]
            == 1
        ),
        timeout=40,
        message="quarantine row did not arrive",
    )
    # rows younger than the replay's cutoff margin (15 s) are left for the next run: wait until these are old enough
    wait_for(
        lambda: ch_query(
            "SELECT count() > 0 AND max(IngestedAt) < now64(3) - toIntervalSecond(20) AS old FROM otel_quarantine.otel_metrics_sum WHERE ServiceName = {s:String}",
            {"s": svc},
        )[0]["old"],
        timeout=60,
        message="quarantined rows missing or too young",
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
    assert (
        run_job(pg_query, wait_for, "otel_quarantine_replay", {"service_name": svc})[
            "status"
        ]
        == "done"
    )
    assert (
        ch_query(
            "SELECT count() AS n FROM otel_quarantine.otel_logs WHERE ServiceName = {s:String}",
            {"s": svc},
        )[0]["n"]
        == 0
    )
    rows = ch_query(
        "SELECT Body, LogAttributes AS la, ResourceAttributes AS ra FROM gitai.otel_logs WHERE ServiceName = {s:String}",
        {"s": svc},
    )
    assert len(rows) == 1
    assert rows[0]["Body"] == ""
    assert set(rows[0]["la"]) == {
        "event.name"
    }  # the fixture has no gitai.* log attribute without the proxy subject header
    assert {k for k in rows[0]["ra"] if not k.startswith("gitai.")} == {"service.name"}
    assert (
        ch_query(
            "SELECT count() AS n FROM gitai.otel_metrics_sum WHERE ServiceName = {s:String}",
            {"s": svc},
        )[0]["n"]
        == 1
    )
    # second job: nothing left to move, nothing changes (OTL-014 criterion 2)
    assert (
        run_job(pg_query, wait_for, "otel_quarantine_replay", {"service_name": svc})[
            "status"
        ]
        == "done"
    )
    assert (
        ch_query(
            "SELECT count() AS n FROM gitai.otel_logs WHERE ServiceName = {s:String}",
            {"s": svc},
        )[0]["n"]
        == 1
    )


# ---- Access and retention ----------------------------------------------------------------------------------------


def test_T18_quarantine_not_readable_by_reader_role():  # OTL-010
    user = f"t18_reader_{uuid.uuid4().hex[:8]}"
    assert ch_exec(f"CREATE USER {user} IDENTIFIED BY 'pw-{user}'").status_code == 200
    try:
        assert ch_exec(f"GRANT gitai_reader TO {user}").status_code == 200
        denied = ch_exec(
            "SELECT 1 FROM otel_quarantine.otel_logs LIMIT 1",
            user=user,
            password=f"pw-{user}",
        )
        assert (
            denied.status_code == 497
            or "ACCESS_DENIED" in denied.text
            or "Not enough privileges" in denied.text
        ), denied.text[:300]
        allowed = ch_exec(
            "SELECT 1 FROM gitai.otel_logs LIMIT 1", user=user, password=f"pw-{user}"
        )
        assert allowed.status_code == 200, allowed.text[:300]
    finally:
        ch_exec(f"DROP USER IF EXISTS {user}")


def test_T18_otel_ttl_90_days(ch_query):  # OTL-011
    tables = [
        "otel_logs",
        "otel_traces",
        "otel_metrics_sum",
        "otel_metrics_gauge",
        "otel_metrics_histogram",
        "otel_metrics_exponential_histogram",
        "otel_metrics_summary",
    ]
    for db in ("gitai", "otel_quarantine"):
        for table in tables:
            ddl = ch_query(f"SHOW CREATE TABLE {db}.{table}")[0]["statement"]
            assert "toIntervalDay(90)" in ddl or "INTERVAL 90 DAY" in ddl, (db, table)


def test_T18_materialized_views_exist(ch_query):  # OTL-012
    views = {
        r["name"]
        for r in ch_query(
            "SELECT name FROM system.tables WHERE database = 'gitai' AND engine = 'MaterializedView'"
        )
    }
    assert {
        "mv_fact_edit_decisions",
        "mv_fact_cc_cost_usd",
        "mv_fact_cc_tokens",
        "mv_fact_active_time",
        "mv_fact_cc_api_errors",
    } <= views

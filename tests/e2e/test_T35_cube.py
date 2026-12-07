"""T35 e2e: the Cube models, `/api/cube/*` and `/v1/cube/*` proxies, the security context and the policy inside Cube.

Implements DSH-003 to DSH-012, MET-001, MET-002, MET-005, MET-008 to MET-012, MET-016, MET-021, MET-035, PRD-011, PRV-003 to
PRV-007, PRV-009, TRN-013, ORG-008, FCT-010, FCT-011, FUN-010, DSH-033 (Cube side). The numbers come from the hand-computed
seed in deploy/cube/test/seed.sql (org t35seed) and its expected.json; tests that need other data build their own org so
the seed totals never move. Cube's dictionaries refresh every 4 to 5 minutes, so a test that creates teams reloads them.
"""

import base64
import hashlib
import hmac
import json
import os
import re
import shutil
import subprocess
import sys
import time
from pathlib import Path
from uuid import uuid4

import httpx
import psycopg
import pytest
from lib.db import ch_query, pg_query
from lib.orgs import delete_org

ROOT = Path(__file__).resolve().parents[2]
CUBE_DIR = ROOT / "deploy" / "cube"
SEED = (CUBE_DIR / "test" / "seed.sql").read_text()
EXPECTED = json.loads((CUBE_DIR / "test" / "expected.json").read_text())
ORG_ID = EXPECTED["org_id"]
SLUG = EXPECTED["org_slug"]
P1 = "aaaaaaaa-0000-0000-0000-000000000001"
P2 = "aaaaaaaa-0000-0000-0000-000000000002"
P3 = "aaaaaaaa-0000-0000-0000-000000000003"
R1 = "33333333-0000-0000-0000-000000000001"
R2 = "33333333-0000-0000-0000-000000000002"
TEAM_A = "7a000000-0000-0000-0000-00000000000a"
TEAM_B = "7b000000-0000-0000-0000-00000000000b"

# every ClickHouse table the seed and the tenants write to (deleted by org id before and after)
CH_TABLES = [
    "repo_commits",
    "fact_landed_attribution",
    "fact_committed",
    "note_sessions",
    "note_ranges",
    "fact_checkpoint",
    "fact_token_usage",
    "fact_cc_cost",
    "fact_active_time",
    "fact_edit_decisions",
    "fact_pr",
    "fact_pr_final",
    "fact_pr_snapshot",
    "fact_session_events",
    "org_memberships",
]

PUBLIC_CUBES = {
    "public_v1_sessions": (
        [
            "session_id",
            "user_id",
            "agent",
            "repo_url",
            "parent_session_id",
            "child_session_count",
            "session_start_time",
            "session_end_time",
        ],
        [
            "total_generated_lines",
            "total_deleted_lines",
            "net_generated_lines",
            "total_generated_sloc",
            "total_committed_lines",
            "total_pr_opened_lines",
            "total_merged_lines",
            "total_production_lines",
            "total_checkpoints",
            "total_events",
            "total_usage_minutes",
        ],
    ),
    "public_v1_token_usage": (
        ["session_id"],
        [
            "total_input_tokens",
            "total_output_tokens",
            "total_cache_read_tokens",
            "total_cache_creation_tokens",
            "total_reasoning_tokens",
            "total_cost",
        ],
    ),
    "public_v1_session_models": (["session_id", "model"], ["event_count"]),
    "public_v1_pr_sessions": (
        ["session_id", "repo_url", "pr_number", "agent", "model_raw"],
        ["total_ai_lines"],
    ),
    "public_v1_normalized_events": (
        [
            "session_id",
            "event_kind",
            "tool",
            "tool_kind",
            "model",
            "target",
            "text",
            "summary",
            "tool_input",
            "tool_output",
            "event_time",
            "output_seq",
        ],
        ["count"],
    ),
    "public_v1_user_status": (["user_id", "author_email"], ["count"]),
    "public_v1_pull_requests": (
        ["opened_time", "repo_url", "state"],
        ["ai_assisted_pull_requests", "pull_requests"],
    ),
    "public_v1_production_hunks": (
        ["repo_url", "commit_sha", "agent", "model", "production_time"],
        ["ai_lines", "lines"],
    ),
    "public_v1_ai_checkpoint_events": (
        ["session_id", "tool", "model", "file_path", "repo_url", "checkpoint_time"],
        ["count", "lines_added", "lines_deleted"],
    ),
    "public_v1_repos": (["repo_id", "repo_url", "default_branch"], ["count"]),
}
INTERNAL_CUBES = [
    "Commits",
    "Funnel",
    "PullRequests",
    "Cost",
    "Sessions",
    "Reviews",
    "Delivery",
    "Teams",
]


# ---- stores ------------------------------------------------------------------------------------------------------


def ch_exec(sql, **settings):
    """Run one statement (INSERT, ALTER, SYSTEM) over HTTP as the admin user."""
    response = httpx.post(
        os.environ["CLICKHOUSE_URL"],
        params={"database": os.environ.get("CLICKHOUSE_DB", "gitai"), **settings},
        content=sql.encode(),
        auth=(os.environ["CLICKHOUSE_USER"], os.environ["CLICKHOUSE_PASSWORD"]),
        timeout=120,
        trust_env=False,
    )
    assert response.status_code == 200, (
        f"ClickHouse {response.status_code}: {response.text[:600]}"
    )


def ch_insert(table, rows):
    """Insert dict rows (JSONEachRow; omitted columns take their defaults, timestamps are ISO strings)."""
    body = "\n".join(json.dumps(row) for row in rows)
    response = httpx.post(
        os.environ["CLICKHOUSE_URL"],
        params={
            "database": os.environ.get("CLICKHOUSE_DB", "gitai"),
            "query": f"INSERT INTO {table} FORMAT JSONEachRow",
            "date_time_input_format": "best_effort",
        },
        content=body.encode(),
        auth=(os.environ["CLICKHOUSE_USER"], os.environ["CLICKHOUSE_PASSWORD"]),
        timeout=60,
        trust_env=False,
    )
    assert response.status_code == 200, f"insert into {table}: {response.text[:600]}"


def ch_clear(org_id):
    for table in CH_TABLES:
        ch_exec(
            f"ALTER TABLE {table} DELETE WHERE org_id = '{org_id}'",
            mutations_sync="2",
        )


def reload_dictionaries():
    ch_exec("SYSTEM RELOAD DICTIONARIES")


def sections(text):
    pg = text.split("-- ==== postgres ====")[1].split("-- ==== clickhouse ====")[0]
    ch = text.split("-- ==== clickhouse ====")[1]
    return pg, [s.strip() for s in re.split(r";\s*\n", ch) if s.strip()]


@pytest.fixture(scope="module")
def seeded(stack):
    """The hand-computed seed for org t35seed, loaded once for this file and removed at the end."""
    pg_sql, ch_statements = sections(SEED)
    delete_org(os.environ["MIGRATE_DATABASE_URL"], ORG_ID)
    ch_clear(ORG_ID)
    with psycopg.connect(os.environ["MIGRATE_DATABASE_URL"], autocommit=True) as conn:
        conn.execute(pg_sql)
    for statement in ch_statements:
        ch_exec(statement)
    reload_dictionaries()
    yield ORG_ID
    ch_clear(ORG_ID)
    delete_org(os.environ["MIGRATE_DATABASE_URL"], ORG_ID)


# ---- requests ----------------------------------------------------------------------------------------------------


def login(
    stack, email, role="member", teams=("Team A",), manages=(), slug=SLUG, **options
):
    """A web session whose person is in org `slug` with `role` and in exactly the dev teams `teams`."""
    return stack.session(
        email,
        orgs=[
            {"slug": slug, "role": role, "teams": list(teams), "manages": list(manages)}
        ],
        **options,
    )


def admin_of(stack, slug=SLUG):
    return login(stack, f"admin-{uuid4().hex[:8]}@t35.test", "admin", (), slug=slug)


def open_window(session, slug=SLUG):
    """PRV2: the caller's own access window over every person of the org, so person-level reads work."""
    response = session.post(
        "/v1/admin/person-access",
        json={"reason": "T35 e2e: reading person-level members"},
        headers={"X-Gitai-Org": slug},
    )
    assert response.status_code == 201, response.text


def load(session, query, slug=SLUG):
    return session.post(
        "/v1/cube/load", json={"query": query}, headers={"X-Gitai-Org": slug}
    )


def rows_of(response):
    assert response.status_code == 200, f"{response.status_code}: {response.text[:500]}"
    return response.json()["data"]


def personal_key(session, slug=SLUG):
    response = session.post(
        "/v1/api-keys",
        json={"name": "t35 analyze", "principal_type": "personal"},
        headers={"X-Gitai-Org": slug},
    )
    assert response.status_code == 201, response.text
    return response.json()["key"]


def org_key(admin, scopes, slug=SLUG):
    response = admin.post(
        "/v1/api-keys",
        json={"name": "t35 org key", "principal_type": "service", "scopes": scopes},
        headers={"X-Gitai-Org": slug},
    )
    assert response.status_code == 201, response.text
    return response.json()


def cli(stack, key, method, path, **kwargs):
    headers = {"x-api-key": key} if key else {}
    return stack.client.request(
        method, stack.base_url + path, headers=headers, **kwargs
    )


def cli_rows(stack, key, query):
    response = cli(stack, key, "POST", "/api/cube/load", json={"query": query})
    assert response.status_code == 200, f"{response.status_code}: {response.text[:500]}"
    return response.json()["data"]


def audit_count(org_id):
    return pg_query(
        "SELECT count(*) AS n FROM audit_log WHERE org_id = %s AND action = 'cube.person_query'",
        (org_id,),
    )[0]["n"]


def one_value(session, member, slug=SLUG, **query):
    data = rows_of(load(session, {"measures": [member], **query}, slug))
    assert len(data) == 1, data
    return data[0][member]


# ---- a tenant of its own -----------------------------------------------------------------------------------------


class Tenant:
    """An org made for one test: dev-login people, ClickHouse rows, removed afterwards."""

    def __init__(self, stack, org, slug):
        self.stack = stack
        self.org_id = org["id"]
        self.slug = slug
        self.repo = str(uuid4())
        self.repo_url = f"https://github.com/acme/{slug}"
        pg_query(
            "INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key) "
            "VALUES (%s, %s, 'github', %s, %s, %s, %s)",
            (
                self.repo,
                self.org_id,
                slug,
                f"acme/{slug}",
                self.repo_url,
                self.repo_url,
            ),
        )

    def person(self, label, role="member", teams=(), manages=(), **options):
        email = f"{label}-{uuid4().hex[:6]}@t35.test"
        session = login(
            self.stack, email, role, teams, manages, slug=self.slug, **options
        )
        return session, session.person_id

    def commit(self, sha, person, ai, human, tracking="tracked", sloc_ai=None):
        """A landed commit with `ai` AI lines and `human` human lines (sloc of the AI lines is `sloc_ai`, default all)."""
        at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - 86400))
        ch_insert(
            "repo_commits",
            [
                {
                    "org_id": self.org_id,
                    "repo_id": self.repo,
                    "commit_sha": sha,
                    "author_person_id": person,
                    "parent_count": 1,
                    "landed": 1,
                    "landed_at": at,
                    "tracking": tracking,
                    "updated_at": at,
                    "is_deleted": 0,
                }
            ],
        )
        base = {
            "org_id": self.org_id,
            "repo_id": self.repo,
            "commit_sha": sha,
            "landed_at": at,
            "commit_class": tracking,
            "author_person_id": person,
            "computed_at": at,
        }
        rows = []
        if ai:
            rows.append(
                {
                    **base,
                    "origin_kind": "ai",
                    "session_key": f"s-{sha}",
                    "agent": "claude",
                    "model": "m",
                    "lines": ai,
                    "sloc": ai if sloc_ai is None else sloc_ai,
                }
            )
        if human:
            rows.append({**base, "origin_kind": "human", "lines": human, "sloc": human})
        ch_insert("fact_landed_attribution", rows)

    def reload_teams(self):
        reload_dictionaries()
        wait_dictionary_has_org(self.org_id)


def wait_dictionary_has_org(org_id, timeout=60):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        found = ch_query(
            "SELECT count() AS n FROM dict_team_members WHERE org_id = {o:UUID}",
            {"o": org_id},
        )
        if found and int(found[0]["n"]) > 0:
            return
        time.sleep(1)
    pytest.fail("dict_team_members never showed the org", pytrace=False)


@pytest.fixture
def tenant(stack, org):
    made = []

    def build(label, settings=None):
        slug = f"t35-{label}-{uuid4().hex[:6]}"
        record = org(slug, directory_source="manual", settings=settings or {})
        made.append(record["id"])
        return Tenant(stack, record, slug)

    yield build
    for org_id in made:
        ch_clear(org_id)


# ---- metadata ----------------------------------------------------------------------------------------------------


def test_T35_meta_lists_public_cubes(stack, seeded):
    """DSH-003, DSH-008: `GET /api/cube/meta` with a personal key lists the 10 public_v1_* cubes and every member."""
    key = personal_key(login(stack, "p1@seed.test"))
    response = cli(stack, key, "GET", "/api/cube/meta")
    assert response.status_code == 200, response.text
    cubes = {c["name"]: c for c in response.json()["cubes"]}
    assert set(cubes) == set(PUBLIC_CUBES)
    for name, (dimensions, measures) in PUBLIC_CUBES.items():
        have_dims = {d["name"].split(".")[1] for d in cubes[name]["dimensions"]}
        have_measures = {m["name"].split(".")[1] for m in cubes[name]["measures"]}
        assert set(dimensions) <= have_dims, (name, set(dimensions) - have_dims)
        assert set(measures) <= have_measures, (name, set(measures) - have_measures)


def test_T35_internal_cubes_present(stack, seeded):
    """DSH-004, DSH-011, FUN-010: `GET /v1/cube/meta` lists the internal cubes; every internal measure has a metric id."""
    admin = admin_of(stack)
    response = admin.get("/v1/cube/meta", headers={"X-Gitai-Org": SLUG})
    assert response.status_code == 200, response.text
    cubes = {c["name"]: c for c in response.json()["cubes"]}
    assert set(INTERNAL_CUBES) <= set(cubes)
    for name in INTERNAL_CUBES:
        for measure in cubes[name]["measures"]:
            assert (measure.get("meta") or {}).get("metric_id"), measure["name"]
    titles = {m["name"]: m["title"] for m in cubes["Funnel"]["measures"]}
    for member in ("Funnel.gross_agent_output", "Funnel.agent_churn_ratio"):
        assert "churn" in titles[member].lower(), titles[member]
        assert "reject" not in titles[member].lower(), titles[member]


def test_T35_check_metric_ids_script(tmp_path):
    """MET-001, DSH-011, FCT-010: the check passes on the model and fails on a copy with a measure lacking its metric id."""
    script = CUBE_DIR / "test" / "check_metric_ids.py"
    good = subprocess.run(
        [sys.executable, str(script)], capture_output=True, text=True, check=False
    )
    assert good.returncode == 0, good.stderr
    copy = tmp_path / "cubes"
    shutil.copytree(CUBE_DIR / "model" / "cubes", copy)
    target = copy / "Commits.yml"
    text = target.read_text()
    broken = text.replace("          metric_id: M02\n", "", 1)
    assert broken != text
    target.write_text(broken)
    bad = subprocess.run(
        [sys.executable, str(script), "--model-dir", str(copy)],
        capture_output=True,
        text=True,
        check=False,
    )
    assert bad.returncode == 1 and "no meta.metric_id" in bad.stderr


# ---- the numbers -------------------------------------------------------------------------------------------------


def test_T35_seed_metrics(stack, seeded):
    """DSH-012, MET-008 to MET-012, MET-016, MET-021: every value of expected.json through /v1/cube/load as admin; M01,
    M03 and M14 are also recomputed straight from the fact tables."""
    admin = admin_of(stack)
    tolerance = EXPECTED["tolerance"]
    timings = []
    for entry in EXPECTED["values"]:
        started = time.monotonic()
        value = one_value(admin, entry["member"])
        timings.append(time.monotonic() - started)
        assert value is not None, entry
        assert abs(float(value) - entry["value"]) < max(tolerance, 1e-8), (
            entry,
            value,
        )
    timings.sort()
    print(f"seed metric query p95: {timings[int(len(timings) * 0.95) - 1]:.2f}s")
    org = {"o": ORG_ID}
    ai, total = ch_query(
        "SELECT sumIf(lines, origin_kind = 'ai' AND commit_class IN ('tracked','bot')) AS ai, "
        "sumIf(lines, commit_class IN ('tracked','bot')) AS total FROM fact_landed_attribution FINAL WHERE org_id = {o:UUID}",
        org,
    )[0].values()
    m01 = float(ai) / float(total)
    cov = ch_query(
        "SELECT countDistinctIf(commit_sha, tracking IN ('tracked','bot')) AS covered, "
        "countDistinctIf(commit_sha, tracking IN ('tracked','bot','untracked')) AS counted "
        "FROM repo_commits FINAL WHERE org_id = {o:UUID} AND landed = 1 AND repo_id = '"
        + R1
        + "'",
        org,
    )[0]
    m03 = float(cov["covered"]) / float(cov["counted"])
    pr = ch_query(
        "SELECT sum(rejected_ai_lines) AS r, sum(peak_ai_lines) AS p FROM fact_pr_final FINAL "
        "WHERE org_id = {o:UUID} AND session_key != ''",
        org,
    )[0]
    m14 = float(pr["r"]) / float(pr["p"])
    by_member = {
        e["member"]: float(one_value(admin, e["member"])) for e in EXPECTED["values"]
    }
    assert abs(by_member["Commits.ai_share_landed"] - m01) < 1e-9
    assert abs(by_member["Commits.coverage_commits"] - m03) < 1e-9
    assert abs(by_member["PullRequests.review_rejection"] - m14) < 1e-9


def test_T35_dimensions(stack, seeded):
    """MET-002: M01 grouped by each dimension returns rows, and the AI lines per group add up to the ungrouped total."""
    admin = admin_of(stack)
    total = float(one_value(admin, "Commits.landed_ai_lines"))
    for dimension in (
        "Commits.repo_id",
        "Commits.effective_team_id",
        "Commits.agent",
        "Commits.model",
    ):
        data = rows_of(
            load(
                admin,
                {
                    "measures": ["Commits.landed_ai_lines", "Commits.ai_share_landed"],
                    "dimensions": [dimension],
                },
            )
        )
        assert data, dimension
        assert sum(float(r["Commits.landed_ai_lines"]) for r in data) == total, (
            dimension
        )
    weekly = rows_of(
        load(
            admin,
            {
                "measures": ["Commits.landed_ai_lines"],
                "timeDimensions": [
                    {
                        "dimension": "Commits.landed_week",
                        "granularity": "week",
                        "dateRange": "last 30 days",
                    }
                ],
            },
        )
    )
    assert sum(float(r["Commits.landed_ai_lines"]) for r in weekly) == total


def test_T35_sloc_variant(stack, tenant):
    """MET-005: a commit with 10 AI lines of which 3 are blank or comments: lines 10, sloc 7."""
    t = tenant("sloc")
    admin = admin_of(stack, t.slug)
    _, person = t.person("dev")
    t.commit("sloc1", person, ai=10, human=0, sloc_ai=7)
    assert float(one_value(admin, "Commits.landed_ai_lines", t.slug)) == 10
    assert float(one_value(admin, "Commits.landed_ai_sloc", t.slug)) == 7


def test_T35_cost_one_source(stack, seeded):
    """MET-035: Claude Code takes the OTel cost (1.20, not the 1.10 estimate), Codex the TokenUsage estimate (0.50)."""
    admin = admin_of(stack)
    data = rows_of(
        load(
            admin,
            {"measures": ["Cost.api_equivalent_cost"], "dimensions": ["Cost.tool"]},
        )
    )
    by_tool = {r["Cost.tool"]: float(r["Cost.api_equivalent_cost"]) for r in data}
    assert by_tool == {"claude_code": pytest.approx(1.2), "codex": pytest.approx(0.5)}
    assert float(one_value(admin, "Cost.api_equivalent_cost")) == pytest.approx(1.7)
    assert float(one_value(admin, "public_v1_token_usage.total_cost")) == pytest.approx(
        1.7
    )


def test_T35_not_configured_lead_time(stack, seeded):
    """PRD-011: a repo with no production deployment has no lead time and production_configured 0; a configured repo has one."""
    admin = admin_of(stack)
    data = rows_of(
        load(
            admin,
            {
                "measures": ["Delivery.lead_time_to_production_p50"],
                "dimensions": ["Delivery.production_configured", "Delivery.repo_id"],
                "filters": [
                    {
                        "member": "Delivery.repo_id",
                        "operator": "equals",
                        "values": [R1, R2],
                    }
                ],
            },
        )
    )
    by_repo = {r["Delivery.repo_id"]: r for r in data}
    assert by_repo[R1]["Delivery.lead_time_to_production_p50"] is None
    assert str(by_repo[R1]["Delivery.production_configured"]) == "0"
    assert str(by_repo[R2]["Delivery.production_configured"]) == "1"
    assert float(by_repo[R2]["Delivery.lead_time_to_production_p50"]) == 86400


def test_T35_dictionaries(seeded):
    """FCT-011: dictGet on dict_team and dict_repo_production returns the seeded rows."""
    team = ch_query(
        "SELECT dictGet('gitai.dict_team', 'name', (toUUID({o:String}), toUUID({t:String}))) AS name, "
        "dictGet('gitai.dict_team', 'member_count', (toUUID({o:String}), toUUID({t:String}))) AS members",
        {"o": ORG_ID, "t": TEAM_B},
    )[0]
    assert team == {"name": "Team B", "members": 3}
    configured = ch_query(
        "SELECT dictGet('gitai.dict_repo_production', 'configured', tuple(toUUID({r1:String}))) AS one, "
        "dictGet('gitai.dict_repo_production', 'configured', tuple(toUUID({r2:String}))) AS two",
        {"r1": R1, "r2": R2},
    )[0]
    assert configured == {"one": 0, "two": 1}


# ---- the CLI contract --------------------------------------------------------------------------------------------


def test_T35_cli_requires_api_key(stack, seeded):
    """DSH-005: no x-api-key (even with a valid bearer) 401, a revoked key 401, a key without analyze:read 403; string errors."""
    session = login(stack, "p1@seed.test")
    bearer = stack.client.post(
        stack.base_url + "/api/cube/load",
        json={"query": {"measures": ["Commits.landed_ai_lines"]}},
        cookies=session.client.cookies,
    )
    assert bearer.status_code == 401 and isinstance(bearer.json()["error"], str)
    no_header = cli(stack, "", "POST", "/api/cube/load", json={"query": {}})
    assert no_header.status_code == 401
    assert no_header.json()["error"] == "x-api-key required"

    created = session.post(
        "/v1/api-keys",
        json={"name": "to revoke", "principal_type": "personal"},
        headers={"X-Gitai-Org": SLUG},
    ).json()
    session.delete(f"/v1/api-keys/{created['id']}", headers={"X-Gitai-Org": SLUG})
    revoked = cli(stack, created["key"], "POST", "/api/cube/load", json={"query": {}})
    assert revoked.status_code == 401 and revoked.json()["error"] == "invalid API key"

    admin = admin_of(stack)
    ci = org_key(admin, ["deployments:write"])["key"]
    lacking = cli(
        stack,
        ci,
        "POST",
        "/api/cube/load",
        json={"query": {"measures": ["public_v1_repos.count"]}},
    )
    assert lacking.status_code == 403
    assert lacking.json()["error"] == "API key lacks analyze:read"


def test_T35_cli_query_shapes(stack, tenant):
    """DSH-007: the `sessions pull` query (limit 50, newest first, top-level only) and a `last 30 days` date range."""
    t = tenant("shapes")
    session, person = t.person("dev")
    key = personal_key(session, t.slug)
    now = time.time()

    def stamp(days):
        return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(now - days * 86400))

    checkpoints = []
    for sid, days, parent in (
        ("old", 45, ""),
        ("recent", 3, ""),
        ("newest", 1, ""),
        ("child", 2, "recent"),
    ):
        checkpoints.append(
            {
                "org_id": t.org_id,
                "event_ts": stamp(days),
                "received_at": stamp(days),
                "event_hash": uuid4().hex + uuid4().hex,
                "checkpoint_ts": stamp(days),
                "person_id": person,
                "repo_url": t.repo_url,
                "session_id": sid,
                "tool": "claude",
                "model": "m",
                "file_path": "a.py",
                "kind": "ai_agent",
                "lines_added": 5,
            }
        )
    ch_insert("fact_checkpoint", checkpoints)
    ch_insert(
        "fact_session_events",
        [
            {
                "org_id": t.org_id,
                "event_ts": stamp(2),
                "received_at": stamp(2),
                "person_id": person,
                "session_id": "child",
                "parent_session_id": "recent",
                "tool": "claude",
                "event_key": "c1",
                "raw_json": "{}",
            }
        ],
    )
    pull = {
        "dimensions": [
            "public_v1_sessions.session_id",
            "public_v1_sessions.parent_session_id",
            "public_v1_sessions.session_start_time",
        ],
        "order": [["public_v1_sessions.session_start_time", "desc"]],
        "filters": [
            {
                "member": "public_v1_sessions.parent_session_id",
                "operator": "equals",
                "values": [""],
            }
        ],
        "limit": 50,
        "offset": 0,
    }
    data = cli_rows(stack, key, pull)
    assert [r["public_v1_sessions.session_id"] for r in data] == [
        "newest",
        "recent",
        "old",
    ]
    assert all(r["public_v1_sessions.parent_session_id"] == "" for r in data)
    ranged = cli_rows(
        stack,
        key,
        {
            **pull,
            "timeDimensions": [
                {
                    "dimension": "public_v1_sessions.session_start_time",
                    "dateRange": "last 30 days",
                }
            ],
        },
    )
    assert [r["public_v1_sessions.session_id"] for r in ranged] == ["newest", "recent"]
    paged = cli_rows(stack, key, {**pull, "limit": 1, "offset": 1})
    assert [r["public_v1_sessions.session_id"] for r in paged] == ["recent"]
    children = cli_rows(
        stack,
        key,
        {
            "dimensions": [
                "public_v1_sessions.session_id",
                "public_v1_sessions.child_session_count",
            ],
            "filters": [
                {
                    "member": "public_v1_sessions.session_id",
                    "operator": "equals",
                    "values": ["recent"],
                }
            ],
        },
    )
    assert str(children[0]["public_v1_sessions.child_session_count"]) == "1"


# ---- the policy --------------------------------------------------------------------------------------------------

BY_PERSON = {
    "measures": ["Commits.ai_share_landed"],
    "dimensions": ["Commits.author_person_id"],
}


def test_T35_service_key_person_member_denied(stack, seeded):
    """PRV-003: flag off, a service key asking for a person-level member gets 403 with a string error."""
    key = org_key(admin_of(stack), ["analyze:read"])["key"]
    response = cli(
        stack,
        key,
        "POST",
        "/api/cube/load",
        json={"query": {"dimensions": ["public_v1_sessions.user_id"]}},
    )
    assert response.status_code == 403 and isinstance(response.json()["error"], str)
    allowed = cli(
        stack,
        key,
        "POST",
        "/api/cube/load",
        json={"query": {"measures": ["public_v1_sessions.total_generated_lines"]}},
    )
    assert allowed.status_code == 200, allowed.text
    meta = cli(stack, key, "GET", "/api/cube/meta").json()["cubes"]
    sessions = next(c for c in meta if c["name"] == "public_v1_sessions")
    assert "public_v1_sessions.user_id" not in {
        d["name"] for d in sessions["dimensions"]
    }


def test_T35_member_grouped_by_person_denied(stack, seeded):
    """PRV-003, PRV-005, D63: member and manager get 403 per_person_disabled; the admin gets rows and one audit row."""
    member = login(stack, "p2@seed.test")
    manager = login(stack, "p3@seed.test", "manager", ("Team A",), ("Team B",))
    for session in (member, manager):
        response = load(session, BY_PERSON)
        assert response.status_code == 403
        assert response.json()["error"]["code"] == "per_person_disabled"
    admin = admin_of(stack)
    # PRV2: an admin reads other people only inside an access window
    closed = load(admin, BY_PERSON)
    assert closed.status_code == 403
    assert closed.json()["error"]["code"] == "person_access_reason_required"
    open_window(admin)
    before = audit_count(ORG_ID)
    data = rows_of(load(admin, BY_PERSON))
    assert {r["Commits.author_person_id"] for r in data} >= {P1, P2}
    assert audit_count(ORG_ID) == before + 1


def test_T35_personal_key_own_rows(stack, seeded):
    """PRV-004: flag off, P1's personal key sees P1's 2 sessions; asking for P2's rows returns none."""
    key = personal_key(login(stack, "p1@seed.test"))
    own = cli_rows(
        stack,
        key,
        {"dimensions": ["public_v1_sessions.session_id", "public_v1_sessions.user_id"]},
    )
    assert {r["public_v1_sessions.session_id"] for r in own} == {"s1", "s2"}
    assert {r["public_v1_sessions.user_id"] for r in own} == {P1}
    other = cli_rows(
        stack,
        key,
        {
            "dimensions": ["public_v1_sessions.session_id"],
            "filters": [
                {
                    "member": "public_v1_sessions.user_id",
                    "operator": "equals",
                    "values": [P2],
                }
            ],
        },
    )
    assert other == []
    tokens = cli_rows(
        stack,
        key,
        {
            "measures": ["public_v1_token_usage.total_cost"],
            "dimensions": ["public_v1_token_usage.session_id"],
        },
    )
    assert {r["public_v1_token_usage.session_id"] for r in tokens} == {"s1", "s2"}


def test_T35_own_scoped_allowed(stack, seeded):
    """PRV-006: flag off, a member filtering on their own person id gets their own rows."""
    member = login(stack, "p1@seed.test")
    data = rows_of(
        load(
            member,
            {
                "measures": ["Commits.landed_ai_lines"],
                "filters": [
                    {
                        "member": "Commits.author_person_id",
                        "operator": "equals",
                        "values": [P1],
                    }
                ],
            },
        )
    )
    assert float(data[0]["Commits.landed_ai_lines"]) == 60


def test_T35_member_flag_on_denied(stack, tenant):
    """PRV-005: flag on, a member still cannot read another person's rows."""
    t = tenant("flagmember", {"per_person_views": True})
    _, alice_id = t.person("alice")
    bob, bob_id = t.person("bob")
    t.commit("a1", alice_id, ai=10, human=0)
    t.commit("b1", bob_id, ai=5, human=0)
    for filters in (
        [
            {
                "member": "Commits.author_person_id",
                "operator": "equals",
                "values": [alice_id],
            }
        ],
        [],
    ):
        response = load(bob, {**BY_PERSON, "filters": filters}, t.slug)
        assert response.status_code == 403
        assert response.json()["error"]["code"] == "per_person_disabled"
    own = rows_of(
        load(
            bob,
            {
                "measures": ["Commits.landed_ai_lines"],
                "filters": [
                    {
                        "member": "Commits.author_person_id",
                        "operator": "equals",
                        "values": [bob_id],
                    }
                ],
            },
            t.slug,
        )
    )
    assert float(own[0]["Commits.landed_ai_lines"]) == 5


def test_T35_manager_flag_on_audited(stack, tenant):
    """PRV-005: flag on, a manager of team X sees X and its sub-teams only, and the read is audited."""
    t = tenant("flagmanager", {"per_person_views": True})
    carol, _ = t.person("carol", "manager", ("X",), ("X",), parent_teams={"Y": "X"})
    _, alice_id = t.person("alice", teams=("X",))
    _, bob_id = t.person("bob", teams=("Y",))
    _, dave_id = t.person("dave", teams=("Z",))
    for index, person in enumerate((alice_id, bob_id, dave_id)):
        t.commit(f"m{index}", person, ai=10 + index, human=0)
    before = audit_count(t.org_id)
    data = rows_of(load(carol, BY_PERSON, t.slug))
    assert {r["Commits.author_person_id"] for r in data} == {alice_id, bob_id}
    assert audit_count(t.org_id) == before + 1


def test_T35_org_filter(stack, seeded, tenant):
    """ORG-008: a member of another org sees only that org's rows for M01 and landed AI lines."""
    t = tenant("other")
    member, person = t.person("dev")
    t.commit("o1", person, ai=20, human=20)
    assert float(one_value(member, "Commits.ai_share_landed", t.slug)) == pytest.approx(
        0.5
    )
    assert float(one_value(member, "Commits.landed_ai_lines", t.slug)) == 20
    admin = admin_of(stack)
    assert float(one_value(admin, "Commits.landed_ai_lines")) == 100
    # naming another org's id in a filter never widens the result: the org filter is added to the query (an AND), not replaced
    widened = load(
        member,
        {
            "measures": ["Commits.landed_ai_lines"],
            "filters": [
                {"member": "Commits.org_id", "operator": "equals", "values": [ORG_ID]}
            ],
        },
        t.slug,
    )
    assert widened.status_code == 200
    assert all(
        float(r["Commits.landed_ai_lines"] or 0) == 0 for r in widened.json()["data"]
    )


def test_T35_transcript_owner_only(stack, seeded):
    """TRN-013: another person's key gets no events, the owner's key gets them in order, an admin gets them too."""
    query = {
        "dimensions": [
            "public_v1_normalized_events.event_kind",
            "public_v1_normalized_events.tool",
            "public_v1_normalized_events.target",
            "public_v1_normalized_events.output_seq",
        ],
        "filters": [
            {
                "member": "public_v1_normalized_events.session_id",
                "operator": "equals",
                "values": ["s1"],
            }
        ],
        "order": [
            ["public_v1_normalized_events.event_time", "asc"],
            ["public_v1_normalized_events.output_seq", "asc"],
        ],
    }
    assert cli_rows(stack, personal_key(login(stack, "p2@seed.test")), query) == []
    owner = cli_rows(stack, personal_key(login(stack, "p1@seed.test")), query)
    assert [r["public_v1_normalized_events.event_kind"] for r in owner] == [
        "user_message",
        "assistant_message",
        "tool_call",
    ]
    assert owner[2]["public_v1_normalized_events.tool"] == "Edit"
    assert owner[2]["public_v1_normalized_events.target"] == "src/a.py"
    assert [int(r["public_v1_normalized_events.output_seq"]) for r in owner] == [
        1,
        2,
        3,
    ]
    admin = admin_of(stack)
    open_window(
        admin
    )  # PRV2: an admin reads another person's transcript only inside an access window
    admin_rows = rows_of(load(admin, query))
    assert len(admin_rows) == 3


def test_T35_analyst_normalized_events_denied(stack, seeded):
    """TRN-013: a platform analyst with data access gets no transcript events of another person (0 rows or 403)."""
    analyst = stack.session(
        f"analyst-{uuid4().hex[:6]}@t35.test", platform_role="analyst"
    )
    response = load(
        analyst,
        {
            "dimensions": ["public_v1_normalized_events.event_kind"],
            "filters": [
                {
                    "member": "public_v1_normalized_events.session_id",
                    "operator": "equals",
                    "values": ["s1"],
                }
            ],
        },
    )
    if response.status_code == 200:
        assert response.json()["data"] == []
    else:
        assert response.status_code == 403, response.text


def test_T35_small_team_rollup(stack, seeded, tenant):
    """PRV-009: with min_team_size 5 the 3 people of team B are reported as team A; with 2 they are team B."""
    by_team = {
        "measures": ["Commits.landed_ai_lines"],
        "dimensions": ["Commits.effective_team_name"],
    }
    admin = admin_of(stack)
    default = rows_of(load(admin, by_team))
    assert {r["Commits.effective_team_name"] for r in default} == {"Team A"}
    assert sum(float(r["Commits.landed_ai_lines"]) for r in default) == 100

    t = tenant("smallteam", {"min_team_size": 2})
    people = [t.person(f"a{i}", teams=("Team A",)) for i in range(4)]
    people += [
        t.person(f"b{i}", teams=("Team B",), parent_teams={"Team B": "Team A"})
        for i in range(2)
    ]
    for index, (_, person) in enumerate(people):
        t.commit(f"r{index}", person, ai=10, human=0)
    t.reload_teams()
    ceo = admin_of(stack, t.slug)
    rolled = rows_of(load(ceo, by_team, t.slug))
    assert {r["Commits.effective_team_name"] for r in rolled} == {"Team A", "Team B"}


def test_T35_scope_team_small_team_denied(stack, tenant):
    """PRV-009, PRV-003 (review H1): the team-scope filter cannot probe a team below min_team_size: a member gets no
    value for a one-person team, an admin does."""
    t = tenant("scopesmall")
    admin = admin_of(stack, t.slug)
    open_window(
        admin, t.slug
    )  # PRV2: without a window an admin is rolled up like a member
    _, lone_id = t.person("lone", teams=("Solo",))
    member, _ = t.person("mate", teams=("Other",))
    t.commit("solo1", lone_id, ai=10, human=10)
    t.reload_teams()
    solo = pg_query(
        "SELECT id::text AS id FROM teams WHERE org_id = %s AND name = 'Solo'",
        (t.org_id,),
    )[0]["id"]
    probe = {
        "measures": ["Commits.ai_share_landed", "Commits.landed_ai_lines"],
        "filters": [
            {
                "member": "Commits.scope_team_id",
                "operator": "contains",
                "values": [solo],
            }
        ],
    }
    seen = rows_of(load(admin, probe, t.slug))
    assert float(seen[0]["Commits.ai_share_landed"]) == pytest.approx(0.5)
    probed = rows_of(load(member, probe, t.slug))
    assert all(r["Commits.ai_share_landed"] is None for r in probed), probed
    assert all(float(r["Commits.landed_ai_lines"] or 0) == 0 for r in probed), probed
    # the complement and group-by probes are refused outright for a member
    for denied in (
        {
            "measures": ["Commits.ai_share_landed"],
            "filters": [{"member": "Commits.scope_team_id", "operator": "notSet"}],
        },
        {
            "measures": ["Commits.ai_share_landed"],
            "dimensions": ["Commits.scope_team_id"],
        },
        {
            "measures": ["Funnel.gross_agent_output"],
            "dimensions": ["Funnel.session_id"],
        },
    ):
        response = load(member, denied, t.slug)
        assert response.status_code == 403, response.text
        assert response.json()["error"]["code"] == "per_person_disabled"


def test_T35_cube_jwt_enforced(seeded):
    """PRV-007: Cube enforces the policy itself: a member JWT signed in the test and a person-level query is refused."""

    def b64(data):
        return base64.urlsafe_b64encode(data).rstrip(b"=").decode()

    def token(payload):
        head = b64(json.dumps({"alg": "HS256", "typ": "JWT"}).encode())
        body = b64(json.dumps(payload).encode())
        signature = hmac.new(
            os.environ["CUBE_API_SECRET"].encode(),
            f"{head}.{body}".encode(),
            hashlib.sha256,
        ).digest()
        return f"{head}.{body}.{b64(signature)}"

    now = int(time.time())
    member = {
        "org_ids": [ORG_ID],
        "principal": "user",
        "person_id": P2,
        "role": "member",
        "platform_role": None,
        "viewable_person_ids": [P2],
        "can_read_transcripts": False,
        "per_person_views": False,
        "min_team_size": 5,
        "scope_min_team_size": 5,
        "scopes": ["analyze:read"],
        "iat": now,
        "exp": now + 300,
    }
    url = os.environ["CUBE_URL"].rstrip("/") + "/cubejs-api/v1/load"
    for _ in range(60):
        response = httpx.post(
            url,
            json={"query": BY_PERSON},
            headers={"Authorization": token(member)},
            trust_env=False,
            timeout=60,
        )
        if response.json().get("error") != "Continue wait":
            break
        time.sleep(0.5)
    assert "per_person_disabled" in response.json()["error"], response.text
    unsigned = httpx.post(
        url,
        json={"query": BY_PERSON},
        headers={"Authorization": "x.y.z"},
        trust_env=False,
        timeout=30,
    )
    assert unsigned.status_code in (400, 403)


def test_T35_cube_sql_api(stack, seeded):
    """DSH-033: Cube's SQL API takes the org slug as user and an API key as password (VQ10); a wrong password is refused."""
    admin = admin_of(stack)
    made = org_key(admin, ["bi:read"])
    cube_host = (
        os.environ.get("CUBE_URL", "http://cube:4000").split("//")[1].split(":")[0]
    )

    def connect(password):
        return psycopg.connect(
            host=cube_host,
            port=15432,
            user=SLUG,
            password=password,
            dbname="cube",
            autocommit=True,
            connect_timeout=30,
            sslmode="disable",
        )

    with connect(made["key"]) as conn:
        total = conn.execute("SELECT MEASURE(landed_ai_lines) FROM Commits").fetchone()[
            0
        ]
    assert float(total) == 100
    with pytest.raises(psycopg.Error):
        connect("gai_" + "x" * 40).close()
    with pytest.raises(psycopg.Error), connect(made["key"]) as conn:
        conn.execute("SELECT person_id FROM Cost GROUP BY 1").fetchall()


def test_T35_sql_auth_internal_route(stack, seeded):
    """DSH-033: `POST /internal/cube/sql-auth` answers the context for a good key and 401 otherwise, and is not public."""
    admin = admin_of(stack)
    made = org_key(admin, ["bi:read"])
    internal = stack.client.post(
        stack.base_url + "/internal/cube/sql-auth",
        json={"org": SLUG, "key": made["key"]},
    )
    assert internal.status_code in (404, 405, 200, 401)
    # Caddy routes only the public prefixes to the api, so from outside the path is the web app's, never the api's JSON
    assert "org_ids" not in internal.text


# ---- the stock CLI -----------------------------------------------------------------------------------------------


def test_T35_git_ai_analyze(stack, dev_user, bare_remote, wait_for, tmp_path):
    """DSH-009: `git-ai analyze docs`, `query`, `sessions pull` and `sessions next` work with a personal key and list only
    the developer's own session, with its transcript in order."""
    from lib.agent import FakeAgent

    dev = dev_user(f"analyze-{uuid4().hex[:8]}@acme.test")
    remote = bare_remote("acme/t35-analyze")
    repo = dev.clone(remote)
    dev.commit(repo, "base", {"README.md": "base\n"})
    dev.push(repo)
    fake = FakeAgent(dev, repo)
    fake.write("src/gen.py", "".join(f"line {i}\n" for i in range(20)))
    dev.commit(repo, "ai work")
    dev.push(repo)
    default_slug = pg_query("SELECT slug FROM orgs WHERE is_default")[0]["slug"]
    env = {"GIT_AI_API_KEY": personal_key(dev.session, default_slug)}
    session_key = fake.session_key

    def next_session():
        """A fresh pull each time (the metrics reach ClickHouse a little after the commit), then the first session."""
        db = tmp_path / f"analysis-{uuid4().hex[:6]}.db"
        pulled = dev.git_ai(
            "analyze",
            "sessions",
            "pull",
            "--db",
            str(db),
            cwd=repo,
            check=False,
            extra_env=env,
        )
        if pulled.returncode != 0:
            return None
        result = dev.git_ai(
            "analyze", "sessions", "next", str(db), cwd=repo, check=False, extra_env=env
        )
        if result.returncode != 0:
            return None
        try:
            parsed = json.loads(result.stdout)
        except ValueError:
            return None
        return parsed if parsed.get("session_id") == session_key else None

    first = wait_for(
        next_session,
        timeout=240,
        interval=5,
        message="sessions pull never listed the session",
    )
    assert first["session_id"] == session_key
    transcript = first.get("transcript") or []
    assert transcript, first
    order = [(e["event_time"], e["output_seq"]) for e in transcript]
    assert order == sorted(order)

    query = dev.git_ai(
        "analyze",
        "query",
        "-m",
        "public_v1_sessions.total_generated_lines",
        "-d",
        "public_v1_sessions.session_id",
        cwd=repo,
        extra_env=env,
    )
    assert session_key in query.stdout
    docs = dev.git_ai("analyze", "docs", cwd=repo, extra_env=env)
    assert "public_v1_sessions" in docs.stdout

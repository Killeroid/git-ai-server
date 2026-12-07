"""T50 e2e: budgets through the full stack, as the admin page uses them.

Implements CST-011, CST-012, MET-052. The page (web/src/app/o/[slug]/admin/budgets) calls exactly these routes with the
CSRF header the harness session adds; the page itself is checked to be served. Spend is a `fact_session_cost` row (the
integration tests cover `cost_allocation` and the arithmetic). The stack is shared: the org, team and people are this
test's own (TS20 item 6).
"""

import json
import uuid

TEAM_SIZE = (
    5  # min_team_size default: a team below it is not shown to members (PRV-009)
)


def _unique(label):
    return f"{label}-{uuid.uuid4().hex[:8]}"


def _default_org(pg_query):
    return pg_query("SELECT id, slug FROM orgs WHERE is_default")[0]


def _month(pg_query):
    return pg_query("SELECT to_char(now() AT TIME ZONE 'utc', 'YYYY-MM') AS m")[0]["m"]


def _run_job(pg_query, wait_for, kind, org_id):
    job = pg_query(
        "INSERT INTO jobs (id, org_id, kind, payload, status) "
        "VALUES (gen_random_uuid(), %s, %s, %s::jsonb, 'queued') RETURNING id",
        [org_id, kind, json.dumps({})],
    )[0]["id"]

    def finished():
        row = pg_query("SELECT status FROM jobs WHERE id = %s", [job])[0]
        return row["status"] in ("done", "failed") and row["status"]

    assert wait_for(finished, timeout=120, message=f"{kind} did not finish") == "done"


def test_T50_budget_page(stack, pg_query, ch_query, wait_for):
    """The admin page sets a team budget; the team status shows it to a member (CST-011), and `budget_check` alerts once."""
    home = _default_org(pg_query)
    team_name = _unique("t50-plat")
    admin = stack.session(f"{_unique('t50-admin')}@acme.test", role="admin")
    members = [
        stack.session(f"{_unique('t50-m')}@acme.test", teams=[team_name])
        for _ in range(TEAM_SIZE)
    ]
    team_id = str(
        pg_query(
            "SELECT id FROM teams WHERE org_id = %s AND name = %s",
            [home["id"], team_name],
        )[0]["id"]
    )

    # the page is part of the web app
    page = admin.get(f"/o/{home['slug']}/admin/budgets")
    assert page.status_code == 200, page.text[:200]

    # a member cannot set a budget (CST-011 criterion 2)
    refused = members[0].put(
        "/v1/admin/budgets",
        json={"scope_kind": "team", "scope_id": team_id, "monthly_usd": 2880},
    )
    assert refused.status_code == 403, refused.text

    # the admin sets it, as the page does
    saved = admin.put(
        "/v1/admin/budgets",
        json={
            "scope_kind": "team",
            "scope_id": team_id,
            "monthly_usd": 2880,
            "alert_percents": [80, 100],
        },
    )
    assert saved.status_code == 200, saved.text
    assert saved.json()["name"] == team_name
    listed = admin.get("/v1/admin/budgets").json()["budgets"]
    assert [b["monthly_usd"] for b in listed if b["scope_id"] == team_id] == [2880]

    # spend of one member this month: 2,690 USD (M44 = 0.934)
    month = _month(pg_query)
    member_id = members[0].person_id
    ch_query(
        "INSERT INTO fact_session_cost (org_id, session_key, external_session_id, person_id, tool, model, cost_usd, first_ts, last_ts, computed_at) "
        "SELECT {org:UUID}, {key:String}, '', {p:UUID}, 'claude', 'claude-sonnet', 2690, now64(3), now64(3), now64(3)",
        {"org": home["id"], "key": _unique("s_t50"), "p": member_id},
    )

    def team_row():
        response = members[1].get(f"/v1/budgets/status?month={month}")
        assert response.status_code == 200, response.text
        rows = [r for r in response.json()["rows"] if r["scope_id"] == team_id]
        return rows[0] if rows else None

    row = wait_for(team_row, timeout=30, message="the team status row")
    assert row["name"] == team_name
    assert row["budget_usd"] == 2880 and row["spent_usd"] == 2690
    assert abs(row["ratio"] - 0.934) < 0.001
    assert row["by_model"] == [{"model": "claude-sonnet", "spent_usd": 2690}]

    # 93.4 % crosses the 80 % threshold only: one alert row, and a second run adds none (CST-012)
    _run_job(pg_query, wait_for, "budget_check", home["id"])
    _run_job(pg_query, wait_for, "budget_check", home["id"])
    alerts = pg_query(
        "SELECT a.percent FROM budget_alerts a JOIN budgets b ON b.id = a.budget_id "
        "WHERE b.scope_id = %s ORDER BY a.percent",
        [team_id],
    )
    assert [a["percent"] for a in alerts] == [80]

    # the admin removes it again; the status no longer lists the team
    budget_id = next(b["id"] for b in listed if b["scope_id"] == team_id)
    assert admin.delete(f"/v1/admin/budgets/{budget_id}").status_code == 204
    assert team_row() is None


def test_T50_cost_allocation_job_runs(stack, pg_query, ch_query, wait_for):
    """`cost_allocation` is scheduled for every org and finishes on the real stack (MET-047); a Claude Code cost row of an
    unjoined session becomes a `fact_session_cost` row and, with no AI lines anywhere, no commit rows."""
    home = _default_org(pg_query)
    session_id = str(uuid.uuid4())
    ch_query(
        "INSERT INTO fact_cc_cost (org_id, ts, email, session_id, tool, model, cost_usd) "
        "SELECT {org:UUID}, now64(3), 'nobody@acme.test', {s:String}, 'claude_code', 'claude-sonnet', 3.25",
        {"org": home["id"], "s": session_id},
    )
    _run_job(pg_query, wait_for, "cost_allocation", home["id"])
    rows = ch_query(
        "SELECT session_key, cost_usd FROM fact_session_cost FINAL WHERE org_id = {org:UUID} AND external_session_id = {s:String}",
        {"org": home["id"], "s": session_id},
    )
    assert len(rows) == 1 and abs(rows[0]["cost_usd"] - 3.25) < 1e-9
    assert rows[0]["session_key"].startswith("s_")
    unallocated = ch_query(
        "SELECT count() AS n FROM fact_commit_cost FINAL WHERE org_id = {org:UUID} AND session_key = {k:String}",
        {"org": home["id"], "k": rows[0]["session_key"]},
    )
    assert int(unallocated[0]["n"]) == 0

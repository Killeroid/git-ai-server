"""T39 e2e: `seat_sync`, `fact_seat_cost` and the `SeatCost` (M31) and `Spend` (M32, M33) cubes.

Implements CST-002, CST-003, CST-005, MET-037, MET-038, MET-039, PRV-003 (SeatCost.person_id). Each test builds an org of
its own (the `org` fixture) and removes its ClickHouse rows afterwards. Cube's dictionaries refresh every 4 to 5 minutes,
so a test that creates teams reloads them. The Entra test points the worker at mock-entra's Graph through the
`mock_entra` fixture; the others use a `manual` org, which makes no Graph call.
"""

import json
import os
import time
from datetime import UTC, datetime
from uuid import uuid4

import httpx
import pytest

CH_TABLES = ["fact_seat_cost", "fact_landed_attribution", "fact_foundry_cost"]


# ---- stores ------------------------------------------------------------------------------------------------------


def ch_exec(sql, **settings):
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
    response = httpx.post(
        os.environ["CLICKHOUSE_URL"],
        params={
            "database": os.environ.get("CLICKHOUSE_DB", "gitai"),
            "query": f"INSERT INTO {table} FORMAT JSONEachRow",
            "date_time_input_format": "best_effort",
        },
        content="\n".join(json.dumps(row) for row in rows).encode(),
        auth=(os.environ["CLICKHOUSE_USER"], os.environ["CLICKHOUSE_PASSWORD"]),
        timeout=60,
        trust_env=False,
    )
    assert response.status_code == 200, f"insert into {table}: {response.text[:600]}"


def now_utc():
    return datetime.now(UTC)


def this_month():
    n = now_utc()
    return f"{n.year}-{n.month:02d}-01"


def month_range():
    """The current UTC month as a Cube dateRange."""
    n = now_utc()
    first = f"{n.year}-{n.month:02d}-01"
    last_year, last_month = (n.year + 1, 1) if n.month == 12 else (n.year, n.month + 1)
    end = datetime(last_year, last_month, 1, tzinfo=UTC).timestamp() - 86400
    return [first, datetime.fromtimestamp(end, UTC).strftime("%Y-%m-%d")]


# ---- a world of one org -------------------------------------------------------------------------------------------


class World:
    """An org with dev-login people; `seat_costs` and `min_team_size` (1, so every team is reported as itself)."""

    def __init__(
        self,
        stack,
        org,
        pg_query,
        ch_query,
        wait_for,
        label,
        seat_costs,
        source="manual",
        min_team_size=1,
    ):
        self.stack, self.pg_query, self.ch_query, self.wait_for = (
            stack,
            pg_query,
            ch_query,
            wait_for,
        )
        slug = f"t39-{label}-{uuid4().hex[:6]}"
        settings = {"min_team_size": min_team_size, "seat_costs": seat_costs}
        self.org = org(slug, directory_source=source, settings=settings)
        self.org_id, self.slug = self.org["id"], slug

    def person(self, label, teams, role="member", parent_teams=None):
        email = f"{label}-{uuid4().hex[:6]}@t39.test"
        session = self.stack.session(
            email,
            orgs=[
                {"slug": self.slug, "role": role, "teams": list(teams), "manages": []}
            ],
            parent_teams=parent_teams,
        )
        return session, session.person_id

    def team_id(self, name):
        rows = self.pg_query(
            "SELECT id FROM teams WHERE org_id = %s AND name = %s", (self.org_id, name)
        )
        return str(rows[0]["id"])

    def seat(self, person_id, product="claude_code", source="manual"):
        self.pg_query(
            "INSERT INTO seat_assignments (org_id, product, person_id, source) VALUES (%s, %s, %s, %s)",
            (self.org_id, product, person_id, source),
        )

    def run_seat_sync(self):
        job_id = self.pg_query(
            "INSERT INTO jobs (id, org_id, kind, payload, status) VALUES (gen_random_uuid(), %s, 'seat_sync', '{}'::jsonb, 'queued') RETURNING id",
            (self.org_id,),
        )[0]["id"]
        row = self.wait_for(
            lambda: next(
                (
                    r
                    for r in self.pg_query(
                        "SELECT status, last_error FROM jobs WHERE id = %s", (job_id,)
                    )
                    if r["status"] in ("done", "failed")
                ),
                None,
            ),
            timeout=90,
            message="seat_sync did not finish",
        )
        assert row["status"] == "done", row

    def facts(self):
        return self.ch_query(
            "SELECT toString(month) AS month, product, toString(person_id) AS person_id, toString(team_id) AS team_id, "
            "toString(cost) AS cost, toString(currency) AS currency FROM fact_seat_cost FINAL "
            "WHERE org_id = {o:UUID} ORDER BY month, person_id, team_id",
            {"o": self.org_id},
        )

    def reload_teams(self):
        ch_exec("SYSTEM RELOAD DICTIONARIES")
        deadline = time.monotonic() + 60
        while time.monotonic() < deadline:
            found = self.ch_query(
                "SELECT count() AS n FROM dict_team_members WHERE org_id = {o:UUID}",
                {"o": self.org_id},
            )
            if found and int(found[0]["n"]) > 0:
                return
            time.sleep(1)
        pytest.fail("dict_team_members never showed the org", pytrace=False)

    def landed(self, person_id, lines, agent="claude"):
        at = now_utc().strftime("%Y-%m-%dT%H:%M:%SZ")
        sha = uuid4().hex
        ch_insert(
            "fact_landed_attribution",
            [
                {
                    "org_id": self.org_id,
                    "repo_id": str(uuid4()),
                    "commit_sha": sha,
                    "landed_at": at,
                    "commit_class": "tracked",
                    "author_person_id": person_id,
                    "computed_at": at,
                    "origin_kind": "ai",
                    "session_key": f"s-{sha[:8]}",
                    "agent": agent,
                    "model": "m",
                    "lines": lines,
                    "sloc": lines,
                }
            ],
        )

    def load(self, session, query):
        return session.post(
            "/v1/cube/load",
            json={"query": query},
            headers={"X-Gitai-Org": self.slug},
        )

    def rows(self, session, query):
        response = self.load(session, query)
        assert response.status_code == 200, (
            f"{response.status_code}: {response.text[:500]}"
        )
        return response.json()["data"]


@pytest.fixture
def world(stack, org, pg_query, ch_query, wait_for):
    made = []

    def build(label, seat_costs, source="manual", min_team_size=1):
        w = World(
            stack,
            org,
            pg_query,
            ch_query,
            wait_for,
            label,
            seat_costs,
            source,
            min_team_size,
        )
        made.append(w.org_id)
        return w

    yield build
    for org_id in made:
        for table in CH_TABLES:
            ch_exec(
                f"ALTER TABLE {table} DELETE WHERE org_id = '{org_id}'",
                mutations_sync="2",
            )


PRICE = [{"product": "claude_code", "monthly_price": 30.0, "currency": "USD"}]


def seat_world(world):
    """Price 30; P1 in teams A and B, P2 in team A; both hold a manual seat; seat_sync has run; dictionaries reloaded."""
    w = world("seats", PRICE)
    _, p1 = w.person("p1", ("A", "B"))
    _, p2 = w.person("p2", ("A",))
    w.seat(p1)
    w.seat(p2)
    w.run_seat_sync()
    w.reload_teams()
    admin = w.stack.session(
        f"admin-{uuid4().hex[:6]}@t39.test",
        orgs=[{"slug": w.slug, "role": "admin", "teams": [], "manages": []}],
    )
    return w, admin, p1, p2


def by_team(w, admin, measure, cube, extra=None):
    query = {
        "measures": [f"{cube}.{measure}"],
        "dimensions": [f"{cube}.effective_team_name"],
        "timeDimensions": [{"dimension": f"{cube}.month", "dateRange": month_range()}],
        **(extra or {}),
    }
    return {
        r[f"{cube}.effective_team_name"]: r[f"{cube}.{measure}"]
        for r in w.rows(admin, query)
    }


# ---- seat_sync -----------------------------------------------------------------------------------------------------


def test_T39_seat_sync_members(world, mock_entra, pg_query):
    """CST-002: the licence group's members hold `entra_group` seats; a leaver drops out and a `manual` row stays."""
    group = f"grp-{uuid4().hex[:8]}"
    w = world(
        "members",
        [{"product": "claude_code", "monthly_price": 30.0, "licence_group_id": group}],
        source="entra",
    )
    emails = {
        n: f"{n}-{uuid4().hex[:6]}@t39.test" for n in ("alice", "bob", "carol", "dave")
    }
    ids = {}
    for name, email in emails.items():
        ids[name] = str(uuid4())
        pg_query(
            "INSERT INTO people (id, display_name, primary_email) VALUES (%s, %s, %s)",
            (ids[name], name, email),
        )
    users = [
        {"id": f"oid-{n}", "mail": e.upper(), "displayName": n, "accountEnabled": True}
        for n, e in emails.items()
    ]
    mock_entra.set_graph(
        users=users,
        groups=[
            {
                "id": group,
                "displayName": "Claude",
                "members": ["oid-alice", "oid-bob", "oid-carol"],
            }
        ],
    )
    w.run_seat_sync()
    rows = pg_query(
        "SELECT person_id, source FROM seat_assignments WHERE org_id = %s",
        (w.org_id,),
    )
    assert {(str(r["person_id"]), r["source"]) for r in rows} == {
        (ids[n], "entra_group") for n in ("alice", "bob", "carol")
    }

    mock_entra.set_graph(
        users=users,
        groups=[
            {
                "id": group,
                "displayName": "Claude",
                "members": ["oid-alice", "oid-carol"],
            }
        ],
    )
    w.seat(ids["dave"], source="manual")
    w.run_seat_sync()
    rows = pg_query(
        "SELECT person_id, source FROM seat_assignments WHERE org_id = %s",
        (w.org_id,),
    )
    assert {(str(r["person_id"]), r["source"]) for r in rows} == {
        (ids["alice"], "entra_group"),
        (ids["carol"], "entra_group"),
        (ids["dave"], "manual"),
    }


def test_T39_seat_sync_allocation(world):
    """CST-003, MET-037: price 30, P1 in teams A and B, P2 in team A: P1 gives 15 to A and 15 to B, P2 gives 30 to A."""
    w, _, p1, p2 = seat_world(world)
    a, b = w.team_id("A"), w.team_id("B")
    rows = [r for r in w.facts() if r["month"] == this_month()]
    got = {(r["person_id"], r["team_id"]): float(r["cost"]) for r in rows}
    assert got == {(p1, a): 15.0, (p1, b): 15.0, (p2, a): 30.0}
    assert {r["currency"] for r in rows} == {"USD"}


# ---- the cubes -----------------------------------------------------------------------------------------------------


def test_T39_cube_m31(world):
    """MET-037: `SeatCost.cost` by team for the month: A = 45, B = 15."""
    w, admin, _, _ = seat_world(world)
    got = by_team(w, admin, "cost", "SeatCost")
    assert {k: float(v) for k, v in got.items()} == {"A": 45.0, "B": 15.0}


def test_T39_m32_empty(world):
    """MET-038: no Foundry rows, so M32 has no rows (the UI says "Foundry spend not connected")."""
    w, admin, _, _ = seat_world(world)
    data = w.rows(
        admin,
        {"measures": ["Spend.foundry_cost"], "dimensions": ["Spend.month"]},
    )
    assert data == []


def test_T39_m32_with_rows(world):
    """MET-038, MET-039: a Foundry row of a developer tool shows in M32 and in the numerator of M33."""
    w, admin, _, p2 = seat_world(world)
    w.landed(p2, 900)
    ch_insert(
        "fact_foundry_cost",
        [
            {
                "org_id": w.org_id,
                "usage_date": now_utc().strftime("%Y-%m-%d"),
                "subscription_id": "sub",
                "resource_group": "rg",
                "project": "p",
                "deployment": "d",
                "model": "claude",
                "meter": "tokens",
                "quantity": 1,
                "cost": "9.000000",
                "currency": "USD",
                "team_id": w.team_id("A"),
                "is_developer_tool": 1,
                "imported_at": now_utc().strftime("%Y-%m-%dT%H:%M:%SZ"),
            }
        ],
    )
    foundry = by_team(w, admin, "foundry_cost", "Spend")
    assert {k: float(v) for k, v in foundry.items()} == {"A": 9.0}
    ratio = by_team(w, admin, "cost_per_landed_ai_line", "Spend")
    assert float(ratio["A"]) == pytest.approx((45 + 9) / 900)


def test_T39_m33(world):
    """MET-039: seat 45 for team A and 900 landed AI lines gives 0.05; team B has no landed lines: NULL."""
    w, admin, _, p2 = seat_world(world)
    w.landed(p2, 900)
    got = by_team(w, admin, "cost_per_landed_ai_line", "Spend")
    assert float(got["A"]) == pytest.approx(0.05)
    assert got["B"] is None


def test_T39_not_configured(world):
    """CST-005: with `seat_costs = []` no row is written, so `SeatCost.cost` returns no rows."""
    w = world("noprice", [])
    _, p1 = w.person("p1", ("A",))
    w.seat(p1)
    w.run_seat_sync()
    w.reload_teams()
    assert w.facts() == []
    admin = w.stack.session(
        f"admin-{uuid4().hex[:6]}@t39.test",
        orgs=[{"slug": w.slug, "role": "admin", "teams": [], "manages": []}],
    )
    data = w.rows(
        admin,
        {"measures": ["SeatCost.cost"], "dimensions": ["SeatCost.effective_team_name"]},
    )
    assert data == []


def test_T39_person_dimension_policy(world):
    """PRV-003: with per_person_views off, a member grouping `SeatCost.cost` by person gets 403 per_person_disabled."""
    w, admin, p1, _ = seat_world(world)
    member, _ = w.person("m1", ("A",))
    query = {
        "measures": ["SeatCost.cost"],
        "dimensions": ["SeatCost.person_id"],
    }
    response = w.load(member, query)
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "per_person_disabled"
    # PRV2: an admin groups by person only inside an access window
    closed = w.load(admin, query)
    assert closed.status_code == 403
    assert closed.json()["error"]["code"] == "person_access_reason_required"
    opened = admin.post(
        "/v1/admin/person-access",
        json={"reason": "T39 e2e: reading SeatCost by person"},
        headers={"X-Gitai-Org": w.slug},
    )
    assert opened.status_code == 201, opened.text
    rows = w.rows(admin, query)
    assert p1 in {r["SeatCost.person_id"] for r in rows}


def test_T39_small_team_rolls_up(world):
    """PRV-009: with min_team_size 2, team B (one person) is reported as its parent A: A = 45 + 15, no B row."""
    w = world("rollup", PRICE, min_team_size=2)
    _, p1 = w.person("p1", ("A", "B"), parent_teams={"B": "A"})
    _, p2 = w.person("p2", ("A",))
    w.seat(p1)
    w.seat(p2)
    w.run_seat_sync()
    w.reload_teams()
    admin = w.stack.session(
        f"admin-{uuid4().hex[:6]}@t39.test",
        orgs=[{"slug": w.slug, "role": "admin", "teams": [], "manages": []}],
    )
    got = by_team(w, admin, "cost", "SeatCost")
    assert {k: float(v) for k, v in got.items()} == {"A": 60.0}
    total = w.rows(
        admin,
        {
            "measures": ["SeatCost.cost"],
            "timeDimensions": [
                {"dimension": "SeatCost.month", "dateRange": month_range()}
            ],
        },
    )
    assert float(total[0]["SeatCost.cost"]) == 60.0

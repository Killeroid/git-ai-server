"""T35F1 e2e: the cost cubes `SessionCost` (M30 per session, M38) and `CommitCost` (M34 to M37), and M39 on `Funnel`.

Implements MET-047 to MET-051, PRV-003 to PRV-005, PRV-009, ORG-008. M44 is not a cube (it reads the `budgets` table in
Postgres): it stays on GET /v1/budgets/status (T50). Each test builds orgs of its own and removes their ClickHouse rows
afterwards. Cube's dictionaries refresh every 4 to 5 minutes, so a test that creates teams or a repo reloads them.

The data of `seed(t)` (all API-equivalent USD):
  sessions   S1 alice claude 10 (20 days old), S2 bob claude 6 (20), S3 alice codex 4 (20), S4 bob claude 100 (1 day old),
             S5 bob codex 20 (20)
  commits    c1 (S1, 6 USD, 600 tokens) and c2 (S1, 4, 400) in merged PR P1; c3 (S5, 20, 2000) in merged PR P3;
             c4 (S4, 100, 50) in open PR P4; merged PR P2 has no cost row
  so         M34 c1 = 6; M35 P1 = 10 USD and 1000 tokens; M36 = (10 + 0 + 20) / 3 = 10; M37 = (1000 + 0 + 2000) / 3 = 1000;
             M38 (settle 14 days) = 10 / (10 + 6 + 4 + 20) = 0.25 (S4 is too young), with 30 days: null.
"""

import json
import os
import time
from uuid import uuid4

import httpx
import pytest
from lib.db import ch_query, pg_query

CH_TABLES = [
    "fact_session_cost",
    "fact_commit_cost",
    "fact_pr",
    "repo_commits",
    "fact_checkpoint",
    "fact_landed_attribution",
]
DAY = 86400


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


def iso(age_days=0):
    return time.strftime(
        "%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() - age_days * DAY)
    )


def reload_dictionaries(org_id):
    ch_exec("SYSTEM RELOAD DICTIONARIES")
    deadline = time.monotonic() + 60
    while time.monotonic() < deadline:
        found = ch_query(
            "SELECT count() AS n FROM dict_team_members WHERE org_id = {o:UUID}",
            {"o": org_id},
        )
        if found and int(found[0]["n"]) > 0:
            return
        time.sleep(1)
    pytest.fail("dict_team_members never showed the org", pytrace=False)


# ---- a tenant ------------------------------------------------------------------------------------------------------


class Tenant:
    def __init__(self, stack, record, slug):
        self.stack, self.org_id, self.slug = stack, record["id"], slug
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

    def person(self, label, role="member", teams=("T1",), manages=(), **options):
        email = f"{label}-{uuid4().hex[:6]}@t35f1.test"
        session = self.stack.session(
            email,
            orgs=[
                {
                    "slug": self.slug,
                    "role": role,
                    "teams": list(teams),
                    "manages": list(manages),
                }
            ],
            **options,
        )
        return session, session.person_id

    def admin(self):
        """An org admin who has opened an access window (PRV2): without one an admin reads no person-level member."""
        session = self.person(f"admin-{uuid4().hex[:4]}", "admin", ())[0]
        opened = session.post(
            "/v1/admin/person-access",
            json={"reason": "T35F1 e2e: reading person-level cost members"},
            headers={"X-Gitai-Org": self.slug},
        )
        assert opened.status_code == 201, opened.text
        return session

    def load(self, session, query):
        return session.post(
            "/v1/cube/load", json={"query": query}, headers={"X-Gitai-Org": self.slug}
        )

    def rows(self, session, query):
        response = self.load(session, query)
        assert response.status_code == 200, (
            f"{response.status_code}: {response.text[:500]}"
        )
        return response.json()["data"]

    def one(self, session, member, **query):
        data = self.rows(session, {"measures": [member], **query})
        assert len(data) == 1, data
        return data[0][member]


@pytest.fixture
def tenant(stack, org):
    made = []

    def build(label, settings=None):
        slug = f"t35f1-{label}-{uuid4().hex[:6]}"
        record = org(
            slug,
            directory_source="manual",
            settings={"min_team_size": 1, **(settings or {})},
        )
        made.append(record["id"])
        return Tenant(stack, record, slug)

    yield build
    for org_id in made:
        for table in CH_TABLES:
            ch_exec(
                f"ALTER TABLE {table} DELETE WHERE org_id = '{org_id}'",
                mutations_sync="2",
            )


def seed(t, alice, bob):
    """The data of the module docstring for tenant `t`; returns the ids it made."""
    ids = {k: str(uuid4()) for k in ("p1", "p2", "p3", "p4")}
    shas = {k: uuid4().hex for k in ("c1", "c2", "c3", "c4")}
    sessions = [
        ("S1", alice, "claude", 10, 20),
        ("S2", bob, "claude", 6, 20),
        ("S3", alice, "codex", 4, 20),
        ("S4", bob, "claude", 100, 1),
        ("S5", bob, "codex", 20, 20),
    ]
    ch_insert(
        "fact_session_cost",
        [
            {
                "org_id": t.org_id,
                "session_key": key,
                "external_session_id": "",
                "person_id": person,
                "tool": tool,
                "model": "m",
                "cost_usd": cost,
                "input_tokens": 100,
                "first_ts": iso(age + 1),
                "last_ts": iso(age),
                "computed_at": iso(),
            }
            for key, person, tool, cost, age in sessions
        ],
    )
    allocations = [
        ("c1", "p1", "S1", 6, 600, 1),
        ("c2", "p1", "S1", 4, 400, 1),
        ("c3", "p3", "S5", 20, 2000, 1),
        ("c4", "p4", "S4", 100, 50, 0),
    ]
    ch_insert(
        "fact_commit_cost",
        [
            {
                "org_id": t.org_id,
                "repo_id": t.repo,
                "commit_sha": shas[c],
                "pr_id": ids[p],
                "session_key": s,
                "model": "m",
                "share": 1.0,
                "cost_usd": cost,
                "tokens": tokens,
                "landed": landed,
                "computed_at": iso(),
            }
            for c, p, s, cost, tokens, landed in allocations
        ],
    )
    ch_insert(
        "repo_commits",
        [
            {
                "org_id": t.org_id,
                "repo_id": t.repo,
                "commit_sha": shas[c],
                "author_person_id": person,
                "parent_count": 1,
                "landed": landed,
                "landed_at": iso(2),
                "tracking": "tracked",
                "updated_at": iso(),
                "is_deleted": 0,
            }
            for c, person, landed in (
                ("c1", alice, 1),
                ("c2", alice, 1),
                ("c3", bob, 1),
                ("c4", bob, 0),
            )
        ],
    )
    prs = [
        ("p1", alice, "merged"),
        ("p2", bob, "merged"),
        ("p3", bob, "merged"),
        ("p4", bob, "open"),
    ]
    ch_insert(
        "fact_pr",
        [
            {
                "org_id": t.org_id,
                "repo_id": t.repo,
                "pr_id": ids[p],
                "number": n + 1,
                "author_person_id": person,
                "state": state,
                "merge_method": "merge",
                "opened_at": iso(5),
                "merged_at": iso(1) if state == "merged" else None,
                "updated_at": iso(),
            }
            for n, (p, person, state) in enumerate(prs)
        ],
    )
    ch_exec("SYSTEM RELOAD DICTIONARIES")
    return {"prs": ids, "commits": shas}


@pytest.fixture
def world(stack, tenant):
    """A flag-off tenant with alice, bob (team T1), carol (manager of T1), an admin, and the module's data."""
    t = tenant("main")
    alice, alice_id = t.person("alice")
    bob, bob_id = t.person("bob")
    carol, _ = t.person("carol", "manager", ("T1",), ("T1",))
    admin = t.admin()
    made = seed(t, alice_id, bob_id)
    reload_dictionaries(t.org_id)
    return {
        "t": t,
        "alice": alice,
        "alice_id": alice_id,
        "bob": bob,
        "bob_id": bob_id,
        "carol": carol,
        "admin": admin,
        **made,
    }


def by(rows, key, measure):
    return {r[key]: r[measure] for r in rows}


# ---- the metrics -----------------------------------------------------------------------------------------------------


def test_T35F1_m34_m35_commit_and_pr_cost(world):
    """MET-047, MET-048: M34 per commit (c1 = 6, c2 = 4), M35 per PR (P1 = 10 USD and 1000 tokens)."""
    t, admin = world["t"], world["admin"]
    per_commit = t.rows(
        admin,
        {
            "measures": ["CommitCost.commit_cost"],
            "dimensions": ["CommitCost.commit_sha"],
        },
    )
    cost = {
        k: float(v)
        for k, v in by(
            per_commit, "CommitCost.commit_sha", "CommitCost.commit_cost"
        ).items()
    }
    assert cost[world["commits"]["c1"]] == pytest.approx(6)
    assert cost[world["commits"]["c2"]] == pytest.approx(4)
    per_pr = t.rows(
        admin,
        {
            "measures": ["CommitCost.pr_cost", "CommitCost.pr_tokens"],
            "dimensions": ["CommitCost.pr_id"],
            "filters": [
                {
                    "member": "CommitCost.pr_id",
                    "operator": "equals",
                    "values": [world["prs"]["p1"]],
                }
            ],
        },
    )
    assert len(per_pr) == 1
    assert float(per_pr[0]["CommitCost.pr_cost"]) == pytest.approx(10)
    assert float(per_pr[0]["CommitCost.pr_tokens"]) == 1000
    # the open PR's cost counts in M35 too, and the organisation total of M34 is every allocation row
    assert float(t.one(admin, "CommitCost.commit_cost")) == pytest.approx(130)


def test_T35F1_m36_m37_average_per_merged_pr(world):
    """MET-049: 3 merged PRs costing 10, 0 and 20 USD: M36 = 10 and M37 = 1000; the open PR is not counted."""
    t, admin = world["t"], world["admin"]
    assert float(t.one(admin, "CommitCost.avg_cost_per_merged_pr")) == pytest.approx(10)
    assert float(t.one(admin, "CommitCost.avg_tokens_per_merged_pr")) == pytest.approx(
        1000
    )
    # cut by repo and team (rows of PRs without cost are in the denominator)
    by_repo = t.rows(
        admin,
        {
            "measures": ["CommitCost.avg_cost_per_merged_pr"],
            "dimensions": ["CommitCost.repo_id"],
        },
    )
    assert float(by_repo[0]["CommitCost.avg_cost_per_merged_pr"]) == pytest.approx(10)
    by_team = t.rows(
        admin,
        {
            "measures": ["CommitCost.avg_cost_per_merged_pr"],
            "dimensions": ["CommitCost.effective_team_name"],
        },
    )
    assert float(by_team[0]["CommitCost.avg_cost_per_merged_pr"]) == pytest.approx(10)
    # cut by agent: only PRs that carry cost of that agent (claude: P1 = 10; codex: P3 = 20), no empty-agent row
    by_agent = t.rows(
        admin,
        {
            "measures": ["CommitCost.avg_cost_per_merged_pr"],
            "dimensions": ["CommitCost.agent"],
        },
    )
    agents = {
        k: float(v)
        for k, v in by(
            by_agent, "CommitCost.agent", "CommitCost.avg_cost_per_merged_pr"
        ).items()
    }
    assert agents == {"claude": pytest.approx(10), "codex": pytest.approx(20)}


def test_T35F1_m36_null_without_merged_prs(stack, tenant):
    """MET-049: a period with no merged PR returns null, never 0."""
    t = tenant("nomerge")
    admin = t.admin()
    ch_insert(
        "fact_session_cost",
        [
            {
                "org_id": t.org_id,
                "session_key": "S1",
                "tool": "claude",
                "model": "m",
                "cost_usd": 3,
                "first_ts": iso(2),
                "last_ts": iso(1),
                "computed_at": iso(),
            }
        ],
    )
    data = t.rows(admin, {"measures": ["CommitCost.avg_cost_per_merged_pr"]})
    assert data == [] or data[0]["CommitCost.avg_cost_per_merged_pr"] is None


def test_T35F1_m38_unlanded_share_uses_the_org_setting(world, tenant):
    """MET-050: with 14 days (the default) S2 (6) and S3 (4) are unlanded and S1 (10) and S5 (20) landed: 10 / 40 = 0.25
    (S4 is too young). With `unlanded_settle_days` 30 in another org no session is settled: null. The value reaches Cube
    through the security context."""
    t, admin = world["t"], world["admin"]
    assert float(t.one(admin, "SessionCost.unlanded_spend_share")) == pytest.approx(
        0.25
    )
    older = tenant("settle30", {"unlanded_settle_days": 30})
    alice, bob = older.person("alice")[1], older.person("bob")[1]
    seed(older, alice, bob)
    reload_dictionaries(older.org_id)
    value = older.rows(
        older.admin(), {"measures": ["SessionCost.unlanded_spend_share"]}
    )
    assert value[0]["SessionCost.unlanded_spend_share"] is None, value
    # M30 per session still has every session
    total = older.one(older.admin(), "SessionCost.session_cost")
    assert float(total) == pytest.approx(140)


def test_T35F1_m30_per_session_cost_and_tokens(world):
    """MET-050: per-session cost (an admin may group by session and person)."""
    t, admin = world["t"], world["admin"]
    data = t.rows(
        admin,
        {
            "measures": ["SessionCost.session_cost", "SessionCost.session_tokens"],
            "dimensions": ["SessionCost.session_id", "SessionCost.person_id"],
        },
    )
    got = {r["SessionCost.session_id"]: r for r in data}
    assert float(got["S4"]["SessionCost.session_cost"]) == pytest.approx(100)
    assert got["S1"]["SessionCost.person_id"] == world["alice_id"]
    assert float(got["S1"]["SessionCost.session_tokens"]) == 100


def test_T35F1_m39_generated_to_production(stack, tenant):
    """MET-051: 1200 lines of gross agent output and 100 AI lines in production: M39 = 12. A repo with no production
    provider counts its landed AI lines, labelled so; a repo with a production deployment counts only lines in production."""
    t = tenant("m39")
    admin = t.admin()
    _, dev = t.person("dev")
    prod_repo = str(uuid4())
    prod_url = f"https://github.com/acme/{t.slug}-prod"
    pg_query(
        "INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key) "
        "VALUES (%s, %s, 'github', %s, %s, %s, %s)",
        (
            prod_repo,
            t.org_id,
            f"{t.slug}-prod",
            f"acme/{t.slug}-prod",
            prod_url,
            prod_url,
        ),
    )
    pg_query(
        "INSERT INTO deployments (id, org_id, repo_id, provider, external_id, sha, environment, is_production, status, created_at, succeeded_at) "
        "VALUES (gen_random_uuid(), %s, %s, 'github_deployments', %s, 'prodsha', 'production', true, 'success', now(), now())",
        (t.org_id, prod_repo, f"d-{t.slug}"),
    )
    for repo, url, lines_in_prod in (
        (t.repo, t.repo_url, None),
        (prod_repo, prod_url, 50),
    ):
        ch_insert(
            "fact_checkpoint",
            [
                {
                    "org_id": t.org_id,
                    "event_ts": iso(),
                    "received_at": iso(),
                    "event_hash": uuid4().hex + uuid4().hex,
                    "checkpoint_ts": iso(1),
                    "person_id": dev,
                    "repo_url": url,
                    "session_id": f"sess-{repo[:8]}",
                    "tool": "claude",
                    "model": "m",
                    "kind": "ai_agent",
                    "lines_added": 1200,
                }
            ],
        )
        # no provider: 100 AI lines landed; provider: two commits of 50, one of them released
        commits = (
            [("a", 100, False)]
            if lines_in_prod is None
            else [("a", 50, True), ("b", 50, False)]
        )
        for suffix, lines, in_production in commits:
            sha = uuid4().hex
            ch_insert(
                "repo_commits",
                [
                    {
                        "org_id": t.org_id,
                        "repo_id": repo,
                        "commit_sha": sha,
                        "author_person_id": dev,
                        "parent_count": 1,
                        "landed": 1,
                        "landed_at": iso(2),
                        "tracking": "tracked",
                        "in_production_at": iso(1) if in_production else None,
                        "updated_at": iso(),
                        "is_deleted": 0,
                    }
                ],
            )
            ch_insert(
                "fact_landed_attribution",
                [
                    {
                        "org_id": t.org_id,
                        "repo_id": repo,
                        "commit_sha": sha,
                        "landed_at": iso(2),
                        "commit_class": "tracked",
                        "author_person_id": dev,
                        "origin_kind": "ai",
                        "session_key": f"s-{sha[:8]}",
                        "agent": "claude",
                        "model": "m",
                        "lines": lines,
                        "sloc": lines,
                        "computed_at": iso(),
                    }
                ],
            )
    reload_dictionaries(t.org_id)
    data = t.rows(
        admin,
        {
            "measures": [
                "Funnel.generated_production_ratio",
                "Funnel.ai_lines_in_production",
            ],
            "dimensions": ["Funnel.repo_url", "Funnel.production_basis"],
        },
    )
    got = {r["Funnel.repo_url"]: r for r in data}
    no_provider = got[t.repo_url]
    assert no_provider["Funnel.production_basis"] == "landed (no production provider)"
    assert float(no_provider["Funnel.generated_production_ratio"]) == pytest.approx(12)
    with_provider = got[prod_url]
    assert with_provider["Funnel.production_basis"] == "production"
    assert float(with_provider["Funnel.ai_lines_in_production"]) == 50
    assert float(with_provider["Funnel.generated_production_ratio"]) == pytest.approx(
        24
    )
    # by model and by team too
    by_model = t.rows(
        admin,
        {
            "measures": ["Funnel.generated_production_ratio"],
            "dimensions": ["Funnel.model"],
        },
    )
    assert float(by_model[0]["Funnel.generated_production_ratio"]) == pytest.approx(
        2400 / 150
    )
    by_team = t.rows(
        admin,
        {
            "measures": ["Funnel.generated_production_ratio"],
            "dimensions": ["Funnel.effective_team_name"],
        },
    )
    assert float(by_team[0]["Funnel.generated_production_ratio"]) == pytest.approx(
        2400 / 150
    )


# ---- privacy ---------------------------------------------------------------------------------------------------------

BY_PERSON = {
    "SessionCost": {
        "measures": ["SessionCost.session_cost"],
        "dimensions": ["SessionCost.person_id"],
    },
    "CommitCost": {
        "measures": ["CommitCost.commit_cost"],
        "dimensions": ["CommitCost.person_id"],
    },
}
BY_SESSION = {
    "SessionCost": {
        "measures": ["SessionCost.session_cost"],
        "dimensions": ["SessionCost.session_id"],
    },
    "CommitCost": {
        "measures": ["CommitCost.commit_cost"],
        "dimensions": ["CommitCost.session_id"],
    },
}


def audit_count(org_id):
    return pg_query(
        "SELECT count(*) AS n FROM audit_log WHERE org_id = %s AND action = 'cube.person_query'",
        (org_id,),
    )[0]["n"]


def test_T35F1_member_and_manager_flag_off_refused(world):
    """PRV-003: flag off, a member and a manager are refused person_id and session_id on both cubes."""
    t = world["t"]
    for session in (world["alice"], world["carol"]):
        for query in (*BY_PERSON.values(), *BY_SESSION.values()):
            response = t.load(session, query)
            assert response.status_code == 403, response.text
            assert response.json()["error"]["code"] == "per_person_disabled"


def test_T35F1_member_own_scoped_allowed(world):
    """PRV-006: a member filtering on their own person id sees their own rows, by session too."""
    t, alice = world["t"], world["alice"]
    own = [
        {
            "member": "SessionCost.person_id",
            "operator": "equals",
            "values": [world["alice_id"]],
        }
    ]
    data = t.rows(
        alice,
        {**BY_SESSION["SessionCost"], "filters": own},
    )
    assert {r["SessionCost.session_id"] for r in data} == {"S1", "S3"}
    total = t.one(alice, "SessionCost.session_cost", filters=own)
    assert float(total) == pytest.approx(14)
    # someone else's id is refused
    other = [
        {
            "member": "SessionCost.person_id",
            "operator": "equals",
            "values": [world["bob_id"]],
        }
    ]
    assert (
        t.load(alice, {**BY_SESSION["SessionCost"], "filters": other}).status_code
        == 403
    )


def test_T35F1_aggregates_are_open_to_members(world):
    """Queries without person-level members are allowed for every principal: M36, M38 and a team cut."""
    t, alice = world["t"], world["alice"]
    assert float(t.one(alice, "CommitCost.avg_cost_per_merged_pr")) == pytest.approx(10)
    assert float(t.one(alice, "SessionCost.unlanded_spend_share")) == pytest.approx(
        0.25
    )
    rows = t.rows(
        alice,
        {
            "measures": ["SessionCost.session_cost"],
            "dimensions": ["SessionCost.effective_team_name"],
        },
    )
    assert float(rows[0]["SessionCost.session_cost"]) == pytest.approx(140)


def test_T35F1_admin_sees_people_and_is_audited(world):
    """PRV-005: an org admin groups by person and by session, in either flag state, and the read is audited."""
    t, admin = world["t"], world["admin"]
    before = audit_count(t.org_id)
    data = t.rows(admin, BY_PERSON["SessionCost"])
    got = {
        r["SessionCost.person_id"]: float(r["SessionCost.session_cost"]) for r in data
    }
    assert got == {
        world["alice_id"]: pytest.approx(14),
        world["bob_id"]: pytest.approx(126),
    }
    t.rows(admin, BY_PERSON["CommitCost"])
    assert audit_count(t.org_id) == before + 2


def test_T35F1_manager_flag_on_sees_viewable_people(stack, tenant):
    """PRV-005: flag on, a manager of T1 sees the people of T1 on person_id and session_id and not those of T2."""
    t = tenant("flagon", {"per_person_views": True})
    _, alice_id = t.person("alice", teams=("T1",))
    _, bob_id = t.person("bob", teams=("T1",))
    _, zed_id = t.person("zed", teams=("T2",))
    carol, _ = t.person("carol", "manager", ("T1",), ("T1",))
    seed(t, alice_id, bob_id)
    ch_insert(
        "fact_session_cost",
        [
            {
                "org_id": t.org_id,
                "session_key": "Sz",
                "person_id": zed_id,
                "tool": "claude",
                "model": "m",
                "cost_usd": 7,
                "first_ts": iso(3),
                "last_ts": iso(2),
                "computed_at": iso(),
            }
        ],
    )
    reload_dictionaries(t.org_id)
    before = audit_count(t.org_id)
    data = t.rows(carol, BY_PERSON["SessionCost"])
    assert {r["SessionCost.person_id"] for r in data} == {alice_id, bob_id}
    by_session = t.rows(carol, BY_SESSION["SessionCost"])
    assert "Sz" not in {r["SessionCost.session_id"] for r in by_session}
    assert audit_count(t.org_id) == before + 1
    # a member still gets nothing about others, whatever the flag
    member, _ = t.person("mia", teams=("T1",))
    assert t.load(member, BY_PERSON["CommitCost"]).status_code == 403


def test_T35F1_personal_and_service_keys(stack, world):
    """PRV-003, PRV-004: a personal key sees its own rows, a service key is refused person members."""
    t = world["t"]

    def key(session, kind, **extra):
        response = session.post(
            "/v1/api-keys",
            json={"name": "t35f1", "principal_type": kind, **extra},
            headers={"X-Gitai-Org": t.slug},
        )
        assert response.status_code == 201, response.text
        return response.json()["key"]

    def cli(k, query):
        return stack.client.request(
            "POST",
            stack.base_url + "/api/cube/load",
            headers={"x-api-key": k},
            json={"query": query},
        )

    personal = key(world["alice"], "personal")
    own = cli(personal, BY_PERSON["SessionCost"])
    assert own.status_code == 200, own.text
    assert {r["SessionCost.person_id"] for r in own.json()["data"]} == {
        world["alice_id"]
    }
    own_sessions = cli(personal, BY_SESSION["CommitCost"])
    assert own_sessions.status_code == 200, own_sessions.text
    assert {r["CommitCost.session_id"] for r in own_sessions.json()["data"]} == {"S1"}
    # naming bob's id gives no rows, never bob's rows
    other = cli(
        personal,
        {
            **BY_SESSION["SessionCost"],
            "filters": [
                {
                    "member": "SessionCost.person_id",
                    "operator": "equals",
                    "values": [world["bob_id"]],
                }
            ],
        },
    )
    assert other.status_code in (200, 403)
    if other.status_code == 200:
        assert other.json()["data"] == []

    service = key(world["admin"], "service", scopes=["analyze:read"])
    for query in (*BY_PERSON.values(), *BY_SESSION.values()):
        refused = cli(service, query)
        assert refused.status_code == 403, refused.text
        assert isinstance(refused.json()["error"], str)
    aggregate = cli(
        service,
        {
            "measures": ["SessionCost.unlanded_spend_share"],
            "dimensions": ["SessionCost.agent"],
        },
    )
    assert aggregate.status_code == 200, aggregate.text


def test_T35F1_two_orgs_never_mix(stack, world, tenant):
    """ORG-008: another org's sessions and PRs never reach this org's totals, and the other way round."""
    t = world["t"]
    other = tenant("other")
    _, dev = other.person("dev")
    ch_insert(
        "fact_session_cost",
        [
            {
                "org_id": other.org_id,
                "session_key": "Sx",
                "person_id": dev,
                "tool": "claude",
                "model": "m",
                "cost_usd": 1000,
                "first_ts": iso(30),
                "last_ts": iso(25),
                "computed_at": iso(),
            }
        ],
    )
    reload_dictionaries(other.org_id)
    assert float(t.one(world["admin"], "SessionCost.session_cost")) == pytest.approx(
        140
    )
    admin_other = other.admin()
    assert float(other.one(admin_other, "SessionCost.session_cost")) == pytest.approx(
        1000
    )
    assert float(other.one(admin_other, "SessionCost.unlanded_spend_share")) == 1
    # a person of this org cannot ask the other org
    denied = world["alice"].post(
        "/v1/cube/load",
        json={"query": {"measures": ["SessionCost.session_cost"]}},
        headers={"X-Gitai-Org": other.slug},
    )
    assert denied.status_code == 403


def test_T35F1_small_team_and_scope_team(stack, tenant):
    """PRV-009: with the default min_team_size 5 a team of two is never reported on its own and its rows count only in
    the org total; the team-scope filter cannot probe it; an admin can."""
    t = tenant("small", {"min_team_size": 5})
    admin = t.admin()
    member, _ = t.person("mate", teams=("Big",))
    _, a = t.person("a", teams=("Tiny",))
    _, b = t.person("b", teams=("Tiny",))
    for i in range(4):
        t.person(f"filler{i}", teams=("Big",))
    seed(t, a, b)
    reload_dictionaries(t.org_id)
    team_query = {
        "measures": ["SessionCost.session_cost"],
        "dimensions": ["SessionCost.effective_team_name"],
    }
    assert t.rows(admin, team_query) == []
    assert float(t.one(admin, "SessionCost.session_cost")) == pytest.approx(140)
    tiny = pg_query(
        "SELECT id::text AS id FROM teams WHERE org_id = %s AND name = 'Tiny'",
        (t.org_id,),
    )[0]["id"]
    for cube, measure in (
        ("SessionCost", "session_cost"),
        ("CommitCost", "commit_cost"),
    ):
        probe = {
            "measures": [f"{cube}.{measure}"],
            "filters": [
                {
                    "member": f"{cube}.scope_team_id",
                    "operator": "contains",
                    "values": [tiny],
                }
            ],
        }
        seen = t.rows(admin, probe)
        assert float(seen[0][f"{cube}.{measure}"]) > 0
        probed = t.rows(member, probe)
        assert all(float(r[f"{cube}.{measure}"] or 0) == 0 for r in probed), probed
        for denied in (
            {
                "measures": [f"{cube}.{measure}"],
                "filters": [{"member": f"{cube}.scope_team_id", "operator": "notSet"}],
            },
            {
                "measures": [f"{cube}.{measure}"],
                "dimensions": [f"{cube}.scope_team_id"],
            },
        ):
            response = t.load(member, denied)
            assert response.status_code == 403, response.text
            assert response.json()["error"]["code"] == "per_person_disabled"


# ---- review fixes ------------------------------------------------------------------------------------------------------


def test_T35F1_pr_cost_is_cut_by_the_authors_team(tenant):
    """F4, MET-049: a PR authored in team B whose only cost comes from a session of team A is counted once, in team B, with
    that cost: M36 by team is B = 10 and team A has no row (numerator and denominator use the same team)."""
    t = tenant("prteam")
    admin = t.admin()
    _, alice = t.person("alice", teams=("A",))
    _, bob = t.person("bob", teams=("B",))
    pr, sha = str(uuid4()), uuid4().hex
    ch_insert(
        "fact_session_cost",
        [
            {
                "org_id": t.org_id,
                "session_key": "Sa",
                "person_id": alice,
                "tool": "claude",
                "model": "m",
                "cost_usd": 10,
                "first_ts": iso(3),
                "last_ts": iso(2),
                "computed_at": iso(),
            }
        ],
    )
    ch_insert(
        "fact_commit_cost",
        [
            {
                "org_id": t.org_id,
                "repo_id": t.repo,
                "commit_sha": sha,
                "pr_id": pr,
                "session_key": "Sa",
                "model": "m",
                "share": 1.0,
                "cost_usd": 10,
                "tokens": 100,
                "landed": 1,
                "computed_at": iso(),
            }
        ],
    )
    ch_insert(
        "fact_pr",
        [
            {
                "org_id": t.org_id,
                "repo_id": t.repo,
                "pr_id": pr,
                "number": 1,
                "author_person_id": bob,
                "state": "merged",
                "merge_method": "merge",
                "opened_at": iso(4),
                "merged_at": iso(1),
                "updated_at": iso(),
            }
        ],
    )
    reload_dictionaries(t.org_id)
    data = t.rows(
        admin,
        {
            "measures": ["CommitCost.avg_cost_per_merged_pr"],
            "dimensions": ["CommitCost.effective_team_name"],
        },
    )
    got = {
        r["CommitCost.effective_team_name"]: float(
            r["CommitCost.avg_cost_per_merged_pr"]
        )
        for r in data
    }
    assert got == {"B": pytest.approx(10)}


def test_T35F1_unmatched_rows_have_null_times_not_1970(tenant):
    """F5: a cost row whose commit has no `repo_commits` row and whose PR has no `fact_pr` row has NULL `commit_time` and
    `merged_at`, never 1970-01-01."""
    t = tenant("nulltime")
    admin = t.admin()
    ch_insert(
        "fact_commit_cost",
        [
            {
                "org_id": t.org_id,
                "repo_id": t.repo,
                "commit_sha": uuid4().hex,
                "pr_id": str(uuid4()),
                "session_key": "Sx",
                "model": "m",
                "share": 1.0,
                "cost_usd": 3,
                "tokens": 1,
                "landed": 0,
                "computed_at": iso(),
            }
        ],
    )
    for member in ("CommitCost.commit_time", "CommitCost.merged_at"):
        data = t.rows(
            admin,
            {
                "measures": ["CommitCost.commit_cost"],
                "timeDimensions": [{"dimension": member, "granularity": "day"}],
            },
        )
        assert data, member
        assert all("1970" not in json.dumps(r) for r in data), data
        assert sum(float(r["CommitCost.commit_cost"]) for r in data) == 3


def test_T35F1_m39_unnormalized_checkpoint_url_lands_in_the_same_bucket(tenant):
    """F6: a checkpoint whose repo_url is spelled differently (upper case, `.git`, trailing slash) is resolved to the repo,
    so numerator and denominator of M39 land in one row with one basis: 1200 / 50 = 24."""
    t = tenant("m39url")
    admin = t.admin()
    _, dev = t.person("dev")
    pg_query(
        "INSERT INTO deployments (id, org_id, repo_id, provider, external_id, sha, environment, is_production, status, created_at, succeeded_at) "
        "VALUES (gen_random_uuid(), %s, %s, 'github_deployments', %s, 'prodsha', 'production', true, 'success', now(), now())",
        (t.org_id, t.repo, f"d-{t.slug}"),
    )
    messy = (
        t.repo_url.replace("https://github.com", "HTTPS://GitHub.com").replace(
            "acme", "Acme"
        )
        + ".git/"
    )
    ch_insert(
        "fact_checkpoint",
        [
            {
                "org_id": t.org_id,
                "event_ts": iso(),
                "received_at": iso(),
                "event_hash": uuid4().hex + uuid4().hex,
                "checkpoint_ts": iso(1),
                "person_id": dev,
                "repo_url": messy,
                "session_id": "sess-m39",
                "tool": "claude",
                "model": "m",
                "kind": "ai_agent",
                "lines_added": 1200,
            }
        ],
    )
    sha = uuid4().hex
    ch_insert(
        "repo_commits",
        [
            {
                "org_id": t.org_id,
                "repo_id": t.repo,
                "commit_sha": sha,
                "author_person_id": dev,
                "parent_count": 1,
                "landed": 1,
                "landed_at": iso(2),
                "tracking": "tracked",
                "in_production_at": iso(1),
                "updated_at": iso(),
                "is_deleted": 0,
            }
        ],
    )
    ch_insert(
        "fact_landed_attribution",
        [
            {
                "org_id": t.org_id,
                "repo_id": t.repo,
                "commit_sha": sha,
                "landed_at": iso(2),
                "commit_class": "tracked",
                "author_person_id": dev,
                "origin_kind": "ai",
                "session_key": "s-m39",
                "agent": "claude",
                "model": "m",
                "lines": 50,
                "sloc": 50,
                "computed_at": iso(),
            }
        ],
    )
    reload_dictionaries(t.org_id)
    data = t.rows(
        admin,
        {
            "measures": [
                "Funnel.generated_production_ratio",
                "Funnel.ai_lines_in_production",
            ],
            "dimensions": ["Funnel.repo_url", "Funnel.production_basis"],
        },
    )
    rows = [r for r in data if r["Funnel.generated_production_ratio"] is not None]
    assert len(rows) == 1, data
    assert rows[0]["Funnel.repo_url"] == t.repo_url
    assert rows[0]["Funnel.production_basis"] == "production"
    assert float(rows[0]["Funnel.generated_production_ratio"]) == pytest.approx(24)


def test_T35F1_grain_members_are_refused_through_cube(world):
    """F1, F2, F3 through the real Cube path: a member cannot read row_key, raw timestamps or commit_sha; an admin can."""
    t, member, admin = world["t"], world["alice"], world["admin"]
    row_keys = [
        {
            "measures": ["SessionCost.session_cost"],
            "dimensions": ["SessionCost.row_key"],
        },
        {"measures": ["CommitCost.commit_cost"], "dimensions": ["CommitCost.row_key"]},
        {
            "measures": ["Funnel.gross_agent_output"],
            "dimensions": ["Funnel.row_key"],
        },
    ]
    # Cube itself refuses a primary key as a hidden member (400, for an admin too); queryRewrite refuses it first for a
    # member (403). Either way no row comes back.
    for query in row_keys:
        assert t.load(member, query).status_code in (400, 403), query
        assert t.load(admin, query).status_code != 200, query
    refused = [
        {
            "measures": ["CommitCost.commit_cost"],
            "dimensions": ["CommitCost.commit_sha"],
        },
        {
            "measures": ["SessionCost.session_cost"],
            "timeDimensions": [
                {"dimension": "SessionCost.day", "granularity": "second"}
            ],
        },
        {
            "measures": ["CommitCost.commit_cost"],
            "timeDimensions": [{"dimension": "CommitCost.merged_at"}],
        },
    ]
    for query in refused:
        response = t.load(member, query)
        assert response.status_code == 403, (query, response.text)
        assert response.json()["error"]["code"] == "per_person_disabled"
    t.rows(
        member,
        {
            "measures": ["SessionCost.session_cost"],
            "timeDimensions": [{"dimension": "SessionCost.day", "granularity": "day"}],
        },
    )
    for query in refused:
        assert t.load(admin, query).status_code == 200, query

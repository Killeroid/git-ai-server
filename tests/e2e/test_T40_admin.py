"""T40 end-to-end tests: the org admin API through the real api and worker.

Requirement IDs: ADM-001, ADM-002, ADM-003, ADM-004, ADM-005, ADM-006, ADM-007, ADM-010, ADM-012, ADM-014, IDN-040,
IDN-041, RET-001, RET-012, PRV-002, PRV-018 (every mutation is audited in its own transaction), PRD-001, PLT-020.

Every test that changes data works in an org of its own (the `org` fixture, deleted at teardown) with fresh sessions
(`stack.session`, never the cached `stack.admin`), so the shared default org keeps its settings and the suite can run in
any order. The role test runs the directory sync of its own org through T47's platform route
(`PUT /v1/platform/orgs/{id}/entra-groups/{group_id}`, mock-entra supplies the Graph); what makes the sync leave a row alone
(`parent_source = 'admin'`, `role_source = 'manual'`, `team_managers.source = 'manual'`) is asserted in the database too.
"""

import json
import random
import uuid

import pytest

NOBODY_UUID = "00000000-0000-4000-8000-000000000000"


# ---- helpers -----------------------------------------------------------------------------------------------------------


def uniq(label="x"):
    return f"{label}-{uuid.uuid4().hex[:8]}"


def make_org(org, label="t40"):
    return org(uniq(label).lower())


def sign_in(stack, rec, role="admin", label=None, email=None, **extra):
    """A fresh web session whose home org is `rec`, with `role` there."""
    email = email or f"{uniq(label or role)}@t40.test"
    return stack.session(
        email,
        orgs=[{"slug": rec["slug"], "role": role}],
        home=rec["slug"],
        **extra,
    )


def audits(pg_query, org_id, action):
    return pg_query(
        "SELECT actor_person_id, target, details FROM audit_log WHERE org_id = %s AND action = %s ORDER BY at, id",
        [org_id, action],
    )


def add_team(pg_query, org_id, name, parent=None):
    team = str(uuid.uuid4())
    pg_query(
        "INSERT INTO teams (id, org_id, name, idp_group_id, parent_team_id) VALUES (%s, %s, %s, %s, %s)",
        [team, org_id, name, f"t40:{team}", parent],
    )
    return team


def add_repo(pg_query, org_id, full_name=None, url=None):
    repo = str(uuid.uuid4())
    full_name = full_name or f"acme/{uniq('repo')}"
    url = url or f"https://github.com/{full_name}"
    pg_query(
        "INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key, last_fetched_at) "
        "VALUES (%s, %s, 'github', %s, %s, %s, %s, now())",
        [repo, org_id, f"t40-{repo}", full_name, url, url.lower()],
    )
    return repo


def add_commit(pg_query, org_id, repo, author_email, tracking="untracked"):
    sha = uuid.uuid4().hex + uuid.uuid4().hex[:8]
    pg_query(
        "INSERT INTO repo_commits (org_id, repo_id, commit_sha, author_email, committer_email, tracking, landed, committed_at, parent_count) "
        "VALUES (%s, %s, %s, %s, %s, %s, false, now(), 1)",
        [org_id, repo, sha, author_email, author_email, tracking],
    )
    return sha


def tracking_of(pg_query, org_id, sha):
    row = pg_query(
        "SELECT tracking, bot_identity FROM repo_commits WHERE org_id = %s AND commit_sha = %s",
        [org_id, sha],
    )[0]
    return row["tracking"], row["bot_identity"]


def run_job(pg_query, wait_for, kind, org_id):
    job = pg_query(
        "INSERT INTO jobs (id, org_id, kind, payload, status) "
        "VALUES (gen_random_uuid(), %s, %s, '{}'::jsonb, 'queued') RETURNING id",
        [org_id, kind],
    )[0]["id"]

    def finished():
        row = pg_query("SELECT status FROM jobs WHERE id = %s", [job])[0]
        return row["status"] in ("done", "failed") and row["status"]

    assert wait_for(finished, timeout=120, message=f"{kind} did not finish") == "done"


def setting(session, key):
    r = session.get(f"/v1/admin/settings/{key}")
    assert r.status_code == 200, r.text
    return r.json()["value"]


def error_code(response):
    return response.json()["error"]["code"]


def entra_world(stack, org, mock_entra, pg_query, label):
    """An org mapped to a mock Entra group through T47's platform route, which runs the directory sync once.

    Returns the org, an org admin session, a `sync()` that runs the sync again (the same route with a new priority) and the person
    ids of two Entra members. The org has no team prefix, so the sync reads no team groups (mock-entra has no typed owners
    route yet, see the skipped tests below). Needs the stack's mock-entra (the api has the ENTRA_* variables)."""
    rec = make_org(org, label)
    org_group = uniq("org")
    emails = {"u1": f"{uniq('u1')}@t40.test", "u2": f"{uniq('u2')}@t40.test"}
    mock_entra.set_graph(
        users=[
            {"id": oid, "mail": mail, "displayName": oid, "accountEnabled": True}
            for oid, mail in emails.items()
        ],
        groups=[{"id": org_group, "displayName": "everyone", "members": ["u1", "u2"]}],
    )
    superuser = stack.session(f"{uniq('su')}@t40.test", platform_role="superuser")

    priority = [0]

    def sync():
        # a repeat of the same mapping is a no-op (no sync), so each call changes the priority
        priority[0] += 1
        done = superuser.put(
            f"/v1/platform/orgs/{rec['id']}/entra-groups/{org_group}",
            json={"priority": priority[0]},
        )
        assert done.status_code == 200, done.text

    sync()
    people = {
        oid: str(
            pg_query("SELECT id FROM people WHERE primary_email = %s", [mail])[0]["id"]
        )
        for oid, mail in emails.items()
    }
    return rec, sign_in(stack, rec), sync, people


# ---- access (ADM-001) --------------------------------------------------------------------------------------------------

ROUTES = [
    ("GET", "/v1/admin/settings", None),
    ("GET", "/v1/admin/settings/min_team_size", None),
    ("PUT", "/v1/admin/settings/min_team_size", {"value": 6}),
    ("DELETE", "/v1/admin/settings/min_team_size", None),
    ("GET", "/v1/admin/agent-identities", None),
    (
        "POST",
        "/v1/admin/agent-identities",
        {"match_kind": "login", "pattern": "x[bot]", "agent": "x"},
    ),
    ("DELETE", f"/v1/admin/agent-identities/{NOBODY_UUID}", None),
    ("GET", "/v1/admin/repo-aliases", None),
    (
        "POST",
        "/v1/admin/repo-aliases",
        {"url": "https://github.com/a/b", "repo_id": NOBODY_UUID},
    ),
    ("DELETE", "/v1/admin/repo-aliases/https%3A%2F%2Fgithub.com%2Fa%2Fb", None),
    ("GET", "/v1/admin/identity-queue", None),
    (
        "POST",
        "/v1/admin/identity-queue/resolve",
        {"kind": "email", "email": "a@b.test", "person_id": NOBODY_UUID},
    ),
    ("GET", "/v1/admin/people?q=a", None),
    ("PUT", f"/v1/admin/people/{NOBODY_UUID}/role", {"role": "member"}),
    ("GET", f"/v1/admin/teams/{NOBODY_UUID}/managers", None),
    ("POST", f"/v1/admin/teams/{NOBODY_UUID}/managers", {"person_id": NOBODY_UUID}),
    ("DELETE", f"/v1/admin/teams/{NOBODY_UUID}/managers/{NOBODY_UUID}", None),
    ("PUT", f"/v1/admin/teams/{NOBODY_UUID}/parent", {"parent_team_id": None}),
    ("POST", "/v1/admin/prompt-exclusion/preview", {"patterns": ["*/a/*"]}),
    ("GET", "/v1/admin/audit-log", None),
    ("GET", "/v1/admin/teams", None),
    ("GET", "/v1/admin/production-config", None),
    (
        "PUT",
        "/v1/admin/production-config",
        {"repo_id": None, "provider": "github_deployments", "params": {}},
    ),
]


def test_T40_member_forbidden(stack, org):
    """ADM-001: members and managers get 403 `forbidden` on every admin route, and nobody signed in gets 401."""
    rec = make_org(org, "t40-forbid")
    member = sign_in(stack, rec, "member")
    manager = sign_in(stack, rec, "manager")
    for method, path, body in ROUTES:
        for who in (member, manager):
            r = who.request(method, path, json=body)
            assert r.status_code == 403, (who.email, method, path, r.text)
            assert error_code(r) == "forbidden", (method, path, r.text)
        r = stack.client.request(
            method,
            stack.base_url + path,
            json=body,
            headers={"X-Requested-With": "gitai-web"},
        )
        assert r.status_code == 401, (method, path, r.text)
        assert error_code(r) == "unauthenticated"
    # a platform analyst is not an org admin either
    analyst = sign_in(stack, rec, "member", platform_role="analyst")
    assert analyst.get("/v1/admin/settings").status_code == 403
    assert sign_in(stack, rec, "admin").get("/v1/admin/settings").status_code == 200


# ---- settings (ADM-002, RET-001, RET-012, PRV-002) ---------------------------------------------------------------------


def test_T40_settings_roundtrip(stack, org, pg_query):
    """ADM-002, RET-001, PRV-018: PUT then GET; one audit row each with {old, new}; a repeat adds none; DELETE resets."""
    rec = make_org(org, "t40-round")
    admin = sign_in(stack, rec)
    r = admin.put("/v1/admin/settings/min_team_size", json={"value": 7})
    assert r.status_code == 200, r.text
    assert r.json() == {"key": "min_team_size", "value": 7, "default": 5}
    assert (
        admin.put(
            "/v1/admin/settings/retention_days.transcripts", json={"value": 180}
        ).status_code
        == 200
    )
    assert setting(admin, "min_team_size") == 7
    assert setting(admin, "retention_days.transcripts") == 180

    rows = audits(pg_query, rec["id"], "settings.min_team_size")
    assert len(rows) == 1 and rows[0]["details"] == {"old": 5, "new": 7}
    assert rows[0]["actor_person_id"] == uuid.UUID(admin.person_id)
    rows = audits(pg_query, rec["id"], "settings.retention_days.transcripts")
    assert (
        len(rows) == 1
        and rows[0]["details"]
        == {
            "old": None,
            "new": 180,
            "dry_run_events": 0,  # ADM1: a finite transcript retention is audited with the dry-run count
        }
    )

    # idempotent: the same value again changes nothing and writes no second row
    assert (
        admin.put("/v1/admin/settings/min_team_size", json={"value": 7}).status_code
        == 200
    )
    assert len(audits(pg_query, rec["id"], "settings.min_team_size")) == 1

    # the list shows value, source and lock for every known key
    items = {i["key"]: i for i in admin.get("/v1/admin/settings").json()["items"]}
    assert len(items) == 24
    assert items["min_team_size"] == {
        "key": "min_team_size",
        "value": 7,
        "source": "org",
        "locked": False,
    }
    assert items["untracked_grace_hours"]["source"] == "builtin"

    # DELETE resets the org to inherit; a second DELETE changes nothing
    assert admin.delete("/v1/admin/settings/min_team_size").status_code == 204
    assert setting(admin, "min_team_size") == 5
    rows = audits(pg_query, rec["id"], "settings.min_team_size")
    assert [r["details"] for r in rows] == [
        {"old": 5, "new": 7},
        {"old": 7, "new": None},
    ]
    assert admin.delete("/v1/admin/settings/min_team_size").status_code == 204
    assert len(audits(pg_query, rec["id"], "settings.min_team_size")) == 2


def test_T40_settings_two_orgs(stack, org):
    """ADM-002, G34 item 9: one org's settings are never another's."""
    a, b = make_org(org, "t40-seta"), make_org(org, "t40-setb")
    admin_a, admin_b = sign_in(stack, a), sign_in(stack, b)
    assert (
        admin_a.put("/v1/admin/settings/min_team_size", json={"value": 9}).status_code
        == 200
    )
    assert setting(admin_a, "min_team_size") == 9
    assert setting(admin_b, "min_team_size") == 5
    # an admin of B cannot reach A's settings by naming A
    r = admin_b.get(
        "/v1/admin/settings/min_team_size", headers={"X-Gitai-Org": a["slug"]}
    )
    assert r.status_code == 403
    assert error_code(r) == "org_forbidden"


def test_T40_settings_default_and_unknown(stack, org):
    """ADM-002: a never-set key returns its default; an unknown key is 404 not_found for GET and PUT."""
    rec = make_org(org, "t40-default")
    admin = sign_in(stack, rec)
    r = admin.get("/v1/admin/settings/low_coverage_threshold")
    assert r.status_code == 200
    assert r.json() == {
        "key": "low_coverage_threshold",
        "value": 0.8,
        "default": 0.8,
    }
    g = admin.get("/v1/admin/settings/foo")
    assert g.status_code == 404 and error_code(g) == "not_found"
    p = admin.put("/v1/admin/settings/foo", json={"value": 1})
    assert p.status_code == 404 and error_code(p) == "not_found"
    assert admin.delete("/v1/admin/settings/foo").status_code == 404


def test_T40_settings_invalid(stack, org, pg_query):
    """ADM-002, RET-012: invalid values are 400 invalid_request, the value is unchanged, and nothing is audited."""
    rec = make_org(org, "t40-invalid")
    admin = sign_in(stack, rec)
    bad = [
        ("min_team_size", "seven"),
        ("min_team_size", 0),
        ("retention_days.transcripts", 0),
        ("leaver_processing_days", 0),
        ("leaver_processing_days", 61),
        ("leaver_processing_days", 2.5),
        ("low_coverage_threshold", 1.5),
        ("production_environments", ["prod", ""]),
        ("prompt_exclusion_patterns", "all"),
        ("pending_upload_hold_days", 61),
        ("pending_upload_quota_mb", 0),
        ("join_request_retry_days", 366),
        ("cost_allocation_days", 6),
        ("cost_allocation_days", 401),
        ("unlanded_settle_days", 91),
        ("seat_costs", "free"),
        ("seat_costs", [{"product": "claude", "monthly_price": 1.234}]),
    ]
    for key, value in bad:
        r = admin.put(f"/v1/admin/settings/{key}", json={"value": value})
        assert r.status_code == 400, (key, value, r.text)
        assert error_code(r) == "invalid_request"
    assert admin.put("/v1/admin/settings/min_team_size", json={}).status_code == 400
    assert setting(admin, "min_team_size") == 5
    assert setting(admin, "leaver_processing_days") == 30
    assert pg_query(
        "SELECT count(*) AS n FROM audit_log WHERE org_id = %s AND action LIKE 'settings.%%'",
        [rec["id"]],
    ) == [{"n": 0}]
    # the edges are accepted
    for key, value in [
        ("leaver_processing_days", 60),
        ("leaver_processing_days", None),
        ("cost_allocation_days", 7),
        (
            "seat_costs",
            [
                {
                    "product": "claude",
                    "monthly_price": 25,
                    "currency": "USD",
                    "licence_group_id": None,
                }
            ],
        ),
    ]:
        assert (
            admin.put(f"/v1/admin/settings/{key}", json={"value": value}).status_code
            == 200
        ), key
    assert setting(admin, "leaver_processing_days") is None


def test_T40_per_person_toggle_audited(stack, org, pg_query):
    """PRV-002, PRV-018: an admin may turn per_person_views on (audited); a manager and a platform analyst get 403."""
    rec = make_org(org, "t40-pp")
    admin = sign_in(stack, rec)
    manager = sign_in(stack, rec, "manager")
    analyst = sign_in(stack, rec, "member", platform_role="analyst")
    r = admin.put("/v1/admin/settings/per_person_views", json={"value": True})
    assert r.status_code == 200 and r.json()["value"] is True
    rows = audits(pg_query, rec["id"], "settings.per_person_views")
    assert len(rows) == 1 and rows[0]["details"] == {"old": False, "new": True}
    assert (
        admin.put(
            "/v1/admin/settings/per_person_views", json={"value": False}
        ).status_code
        == 200
    )
    for who in (manager, analyst):
        r = who.put("/v1/admin/settings/per_person_views", json={"value": True})
        assert r.status_code == 403
    assert setting(admin, "per_person_views") is False
    assert len(audits(pg_query, rec["id"], "settings.per_person_views")) == 2


def test_T40_exclusion_patterns(stack, org, pg_query):
    """ADM-010, PRV-017: PUT two patterns; GET returns both; the org row keeps add/remove; one audit row."""
    rec = make_org(org, "t40-excl")
    admin = sign_in(stack, rec)
    patterns = ["*/acme/secret*", "*/bob/*"]
    r = admin.put(
        "/v1/admin/settings/prompt_exclusion_patterns", json={"value": patterns}
    )
    assert r.status_code == 200, r.text
    assert setting(admin, "prompt_exclusion_patterns") == patterns
    stored = pg_query(
        "SELECT value FROM settings WHERE org_id = %s AND key = 'prompt_exclusion_patterns'",
        [rec["id"]],
    )[0]["value"]
    assert stored == {"add": patterns, "remove": []}
    rows = audits(pg_query, rec["id"], "settings.prompt_exclusion_patterns")
    assert len(rows) == 1
    assert rows[0]["details"] == {"old": [], "new": patterns}
    # removing one pattern
    admin.put(
        "/v1/admin/settings/prompt_exclusion_patterns", json={"value": patterns[:1]}
    )
    assert setting(admin, "prompt_exclusion_patterns") == patterns[:1]


def test_T40_settings_locked(stack, org, pg_query):
    """ADM-002, G34 item 9: a key locked for the deployment is 409 setting_locked for PUT and DELETE, and listed as locked."""
    rec = make_org(org, "t40-lock")
    admin = sign_in(stack, rec)
    pg_query(
        "INSERT INTO deployment_settings (key, value, locked) VALUES ('late_note_reconcile_days', '21'::jsonb, true) "
        "ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, locked = true"
    )
    try:
        r = admin.put("/v1/admin/settings/late_note_reconcile_days", json={"value": 10})
        assert r.status_code == 409 and error_code(r) == "setting_locked"
        d = admin.delete("/v1/admin/settings/late_note_reconcile_days")
        assert d.status_code == 409 and error_code(d) == "setting_locked"
        item = next(
            i
            for i in admin.get("/v1/admin/settings").json()["items"]
            if i["key"] == "late_note_reconcile_days"
        )
        assert item == {
            "key": "late_note_reconcile_days",
            "value": 21,
            "source": "deployment",
            "locked": True,
        }
        assert audits(pg_query, rec["id"], "settings.late_note_reconcile_days") == []
    finally:
        pg_query(
            "DELETE FROM deployment_settings WHERE key = 'late_note_reconcile_days'"
        )


def test_T40_org_key_settings_scope(stack, org, pg_query):
    """ADM-002, G37 item 2: an org key with admin:settings reads and writes settings (audited, actor NULL), nothing else."""
    rec = make_org(org, "t40-key")
    admin = sign_in(stack, rec)
    made = admin.post(
        "/v1/api-keys",
        json={"name": "t40", "principal_type": "service", "scopes": ["admin:settings"]},
    )
    assert made.status_code == 201, made.text
    key = made.json()["key"]
    headers = {"X-API-Key": key}
    put = stack.client.put(
        stack.base_url + "/v1/admin/settings/min_team_size",
        json={"value": 8},
        headers=headers,
    )
    assert put.status_code == 200, put.text
    assert setting(admin, "min_team_size") == 8
    rows = audits(pg_query, rec["id"], "settings.min_team_size")
    assert len(rows) == 1
    assert rows[0]["actor_person_id"] is None
    assert rows[0]["details"] == {
        "old": 5,
        "new": 8,
        "api_key_id": made.json()["id"],
    }
    # the key reaches the settings routes only
    other = stack.client.get(stack.base_url + "/v1/admin/people?q=a", headers=headers)
    assert other.status_code in (401, 403)
    plain = admin.post(
        "/v1/api-keys",
        json={
            "name": "t40-noscope",
            "principal_type": "ci",
            "scopes": ["deployments:write"],
        },
    )
    refused = stack.client.get(
        stack.base_url + "/v1/admin/settings",
        headers={"X-API-Key": plain.json()["key"]},
    )
    assert refused.status_code == 403


# ---- exclusion preview (ADM-010) ---------------------------------------------------------------------------------------


def test_T40_exclusion_preview(stack, org, pg_query):
    """ADM-010 (AC2): preview lists the repos each pattern matches, marks alias-only matches, is read-only and org-scoped."""
    rec, other = make_org(org, "t40-prev"), make_org(org, "t40-prevb")
    run = uuid.uuid4().hex[:8]
    add_repo(pg_query, rec["id"], f"acme/alpha-{run}")
    secret = add_repo(pg_query, rec["id"], f"acme/secret-x-{run}")
    add_repo(pg_query, other["id"], f"acme/secret-y-{run}")
    admin = sign_in(stack, rec)
    alias = admin.post(
        "/v1/admin/repo-aliases",
        json={"url": f"https://github.com/bob{run}/secret-x-{run}", "repo_id": secret},
    )
    assert alias.status_code == 201, alias.text
    before = pg_query(
        "SELECT count(*) AS n FROM audit_log WHERE org_id = %s", [rec["id"]]
    )

    r = admin.post(
        "/v1/admin/prompt-exclusion/preview",
        json={"patterns": ["*/acme/secret*", "*/nomatch/*", f"*/bob{run}/*"]},
    )
    assert r.status_code == 200, r.text
    items = {i["pattern"]: i["repos"] for i in r.json()["items"]}
    assert items["*/acme/secret*"] == [
        {"repo_id": secret, "full_name": f"acme/secret-x-{run}", "via_alias": False}
    ]
    assert items["*/nomatch/*"] == []
    assert items[f"*/bob{run}/*"] == [
        {"repo_id": secret, "full_name": f"acme/secret-x-{run}", "via_alias": True}
    ]
    # read-only: no audit row, no settings row
    assert (
        pg_query("SELECT count(*) AS n FROM audit_log WHERE org_id = %s", [rec["id"]])
        == before
    )
    assert pg_query(
        "SELECT count(*) AS n FROM settings WHERE org_id = %s", [rec["id"]]
    ) == [{"n": 0}]
    # the other org's repo never shows in this org's preview
    assert all(
        "secret-y" not in repo["full_name"]
        for repos in items.values()
        for repo in repos
    )
    assert (
        admin.post(
            "/v1/admin/prompt-exclusion/preview", json={"patterns": "x"}
        ).status_code
        == 400
    )


# ---- agent identities (ADM-003) ----------------------------------------------------------------------------------------


def seed_identities(pg_query, wait_for, org_id):
    """The worker seeds the deployment-wide rows on its first sweep."""
    run_job(pg_query, wait_for, "sweep", org_id)


def test_T40_agent_identity_seeded(stack, org, pg_query, wait_for):
    """ADM-003: a fresh deployment lists the upstream and GitHub agents and the automation identities."""
    rec = make_org(org, "t40-seed")
    seed_identities(pg_query, wait_for, rec["id"])
    admin = sign_in(stack, rec)
    r = admin.get("/v1/admin/agent-identities")
    assert r.status_code == 200
    items = r.json()["items"]
    by_pattern = {(i["match_kind"], i["pattern"]): i for i in items}
    for pattern in ("copilot-swe-agent[bot]", "claude[bot]"):
        row = by_pattern[("login", pattern)]
        assert row["agent"] != "automation" and row["enabled"] is True
    for pattern in ("dependabot[bot]", "renovate[bot]", "github-actions[bot]"):
        assert by_pattern[("login", pattern)]["agent"] == "automation"
    assert set(items[0]) >= {
        "id",
        "match_kind",
        "pattern",
        "agent",
        "source",
        "enabled",
    }
    assert {i["source"] for i in items} >= {"upstream", "github"}


def test_T40_agent_identity_manual(stack, org, pg_query, wait_for):
    """ADM-003: a manual identity is created (audited), duplicates are 409, an untracked commit by it is swept to `bot`."""
    rec, other = make_org(org, "t40-agent"), make_org(org, "t40-agentb")
    admin = sign_in(stack, rec)
    login = f"t40-{uuid.uuid4().hex[:6]}[bot]"
    body = {"match_kind": "login", "pattern": login, "agent": "t40-bot"}
    r = admin.post("/v1/admin/agent-identities", json=body)
    assert r.status_code == 201, r.text
    created = r.json()
    assert created["source"] == "manual" and created["enabled"] is True
    assert admin.post("/v1/admin/agent-identities", json=body).status_code == 409
    upper = dict(body, pattern=login.upper())
    assert admin.post("/v1/admin/agent-identities", json=upper).status_code == 409
    assert (
        admin.post(
            "/v1/admin/agent-identities",
            json={"match_kind": "nope", "pattern": "x", "agent": "x"},
        ).status_code
        == 400
    )
    rows = audits(pg_query, rec["id"], "agent_identity.create")
    assert len(rows) == 1 and rows[0]["target"] == created["id"]

    repo = add_repo(pg_query, rec["id"])
    sha = add_commit(pg_query, rec["id"], repo, f"123+{login}@users.noreply.github.com")
    run_job(pg_query, wait_for, "sweep", rec["id"])
    assert tracking_of(pg_query, rec["id"], sha) == ("bot", "t40-bot")

    # the other org neither sees nor uses it
    assert all(
        i["id"] != created["id"]
        for i in sign_in(stack, other).get("/v1/admin/agent-identities").json()["items"]
    )
    repo_b = add_repo(pg_query, other["id"])
    sha_b = add_commit(
        pg_query, other["id"], repo_b, f"123+{login}@users.noreply.github.com"
    )
    run_job(pg_query, wait_for, "sweep", other["id"])
    assert tracking_of(pg_query, other["id"], sha_b)[0] == "untracked"
    # another org's admin cannot delete it
    assert (
        sign_in(stack, other)
        .delete(f"/v1/admin/agent-identities/{created['id']}")
        .status_code
        == 404
    )

    # deleting an org row removes it for good; the commit already classified stays
    d = admin.delete(f"/v1/admin/agent-identities/{created['id']}")
    assert d.status_code == 200 and d.json() == {
        "id": created["id"],
        "result": "deleted",
    }
    assert len(audits(pg_query, rec["id"], "agent_identity.delete")) == 1
    assert (
        admin.delete(f"/v1/admin/agent-identities/{created['id']}").status_code == 404
    )
    assert tracking_of(pg_query, rec["id"], sha)[0] == "bot"


def test_T40_disable_upstream_identity(stack, org, pg_query, wait_for):
    """ADM-003: an org admin disables a deployment-wide row for the org only; the row is unchanged; other orgs keep it."""
    seeder, a, b = (
        make_org(org, "t40-dseed"),
        make_org(org, "t40-disa"),
        make_org(org, "t40-disb"),
    )
    seed_identities(pg_query, wait_for, seeder["id"])
    admin_a, admin_b = sign_in(stack, a), sign_in(stack, b)
    row = next(
        i
        for i in admin_a.get("/v1/admin/agent-identities").json()["items"]
        if i["pattern"] == "cursor[bot]" and i["match_kind"] == "login"
    )
    assert row["source"] == "upstream"
    before = pg_query(
        "SELECT org_id, enabled, pattern, agent, updated_at FROM agent_identities WHERE id = %s",
        [row["id"]],
    )
    d = admin_a.delete(f"/v1/admin/agent-identities/{row['id']}")
    assert d.status_code == 200
    assert d.json() == {"id": row["id"], "result": "disabled"}
    assert (
        pg_query(
            "SELECT org_id, enabled, pattern, agent, updated_at FROM agent_identities WHERE id = %s",
            [row["id"]],
        )
        == before
    )
    assert pg_query(
        "SELECT count(*) AS n FROM org_disabled_agent_identities WHERE org_id = %s AND agent_identity_id = %s",
        [a["id"], row["id"]],
    ) == [{"n": 1}]
    # idempotent: a second disable changes nothing and writes no second audit row
    assert (
        admin_a.delete(f"/v1/admin/agent-identities/{row['id']}").json()["result"]
        == "disabled"
    )
    assert len(audits(pg_query, a["id"], "agent_identity.disable")) == 1
    listed_a = next(
        i
        for i in admin_a.get("/v1/admin/agent-identities").json()["items"]
        if i["id"] == row["id"]
    )
    listed_b = next(
        i
        for i in admin_b.get("/v1/admin/agent-identities").json()["items"]
        if i["id"] == row["id"]
    )
    assert listed_a["enabled"] is False and listed_b["enabled"] is True

    email = "123+cursor[bot]@users.noreply.github.com"
    sha_a = add_commit(pg_query, a["id"], add_repo(pg_query, a["id"]), email)
    sha_b = add_commit(pg_query, b["id"], add_repo(pg_query, b["id"]), email)
    run_job(pg_query, wait_for, "sweep", a["id"])
    run_job(pg_query, wait_for, "sweep", b["id"])
    assert tracking_of(pg_query, a["id"], sha_a)[0] == "untracked"
    assert tracking_of(pg_query, b["id"], sha_b) == ("bot", "cursor-agent")


# ---- repo aliases (ADM-004) --------------------------------------------------------------------------------------------


def test_T40_repo_alias(stack, org, pg_query):
    """ADM-004, PRV-018: a manual alias is created (audited), a duplicate is 409, only manual rows are removed; org-scoped."""
    rec, other = make_org(org, "t40-alias"), make_org(org, "t40-aliasb")
    run = uuid.uuid4().hex[:8]
    alpha = add_repo(pg_query, rec["id"], f"acme/alpha-{run}")
    foreign = add_repo(pg_query, other["id"], f"acme/beta-{run}")
    admin, admin_b = sign_in(stack, rec), sign_in(stack, other)
    url = f"https://github.com/someone{run}/alpha-fork"
    r = admin.post("/v1/admin/repo-aliases", json={"url": url, "repo_id": alpha})
    assert r.status_code == 201, r.text
    assert r.json() == {
        "url_key": url.lower(),
        "repo_id": alpha,
        "repo_full_name": f"acme/alpha-{run}",
        "source": "manual",
    }
    stored = pg_query(
        "SELECT org_id, repo_id, source FROM repo_aliases WHERE url_key = %s",
        [url.lower()],
    )
    assert stored == [
        {
            "org_id": uuid.UUID(rec["id"]),
            "repo_id": uuid.UUID(alpha),
            "source": "manual",
        }
    ]
    again = admin.post("/v1/admin/repo-aliases", json={"url": url, "repo_id": alpha})
    assert again.status_code == 409 and error_code(again) == "conflict"
    # a URL that already names a repository is taken too, and so is one named by another org's alias
    taken = admin.post(
        "/v1/admin/repo-aliases",
        json={"url": f"https://github.com/acme/alpha-{run}", "repo_id": alpha},
    )
    assert taken.status_code == 409
    assert (
        admin_b.post(
            "/v1/admin/repo-aliases", json={"url": url, "repo_id": foreign}
        ).status_code
        == 409
    )
    # another org's repo cannot be aliased; a bad URL is 400
    assert (
        admin.post(
            "/v1/admin/repo-aliases",
            json={"url": f"https://github.com/x{run}/y", "repo_id": foreign},
        ).status_code
        == 404
    )
    assert (
        admin.post(
            "/v1/admin/repo-aliases", json={"url": "not a url at all", "repo_id": alpha}
        ).status_code
        == 400
    )
    rows = audits(pg_query, rec["id"], "repo_alias.create")
    assert len(rows) == 1 and rows[0]["target"] == url.lower()

    listed = admin.get("/v1/admin/repo-aliases").json()["items"]
    assert [i["url_key"] for i in listed] == [url.lower()]
    assert admin_b.get("/v1/admin/repo-aliases").json()["items"] == []
    quoted = url.lower().replace(":", "%3A").replace("/", "%2F")
    assert admin_b.delete(f"/v1/admin/repo-aliases/{quoted}").status_code == 404

    # only manual aliases can be removed
    fork = f"https://github.com/forker{run}/alpha"
    pg_query(
        "INSERT INTO repo_aliases (org_id, url_key, repo_id, source) VALUES (%s, %s, %s, 'fork')",
        [rec["id"], fork.lower(), alpha],
    )
    refused = admin.delete(
        f"/v1/admin/repo-aliases/{fork.lower().replace(':', '%3A').replace('/', '%2F')}"
    )
    assert refused.status_code == 409
    assert admin.delete(f"/v1/admin/repo-aliases/{quoted}").status_code == 204
    assert admin.delete(f"/v1/admin/repo-aliases/{quoted}").status_code == 404
    assert len(audits(pg_query, rec["id"], "repo_alias.delete")) == 1


# ---- teams (ADM-014, IDN-040, IDN-041) ---------------------------------------------------------------------------------


def test_T40_team_parent(stack, org, pg_query):
    """ADM-014: set a parent (audited, parent_source admin), cycles are 409, members get 403, other orgs 404, null clears."""
    rec, other = make_org(org, "t40-tp"), make_org(org, "t40-tpb")
    x = add_team(pg_query, rec["id"], "X")
    y = add_team(pg_query, rec["id"], "Y")
    z = add_team(pg_query, rec["id"], "Z")
    admin, member = sign_in(stack, rec), sign_in(stack, rec, "member")
    r = admin.put(f"/v1/admin/teams/{y}/parent", json={"parent_team_id": x})
    assert r.status_code == 200, r.text
    assert r.json() == {"team_id": y, "parent_team_id": x, "parent_source": "admin"}
    rows = audits(pg_query, rec["id"], "team.parent_set")
    assert len(rows) == 1 and rows[0]["details"] == {"old": None, "new": x}
    db = pg_query("SELECT parent_team_id, parent_source FROM teams WHERE id = %s", [y])[
        0
    ]
    assert (str(db["parent_team_id"]), db["parent_source"]) == (x, "admin")
    # idempotent
    assert (
        admin.put(f"/v1/admin/teams/{y}/parent", json={"parent_team_id": x}).status_code
        == 200
    )
    assert len(audits(pg_query, rec["id"], "team.parent_set")) == 1

    # cycles: the team itself, a direct loop, a longer loop
    for team, parent in [(x, y), (x, x)]:
        c = admin.put(f"/v1/admin/teams/{team}/parent", json={"parent_team_id": parent})
        assert c.status_code == 409 and error_code(c) == "conflict", (team, parent)
    assert (
        admin.put(f"/v1/admin/teams/{z}/parent", json={"parent_team_id": y}).status_code
        == 200
    )
    assert (
        admin.put(f"/v1/admin/teams/{x}/parent", json={"parent_team_id": z}).status_code
        == 409
    )
    assert (
        pg_query("SELECT parent_team_id FROM teams WHERE id = %s", [x])[0][
            "parent_team_id"
        ]
        is None
    )

    # unknown team or parent; another org's team; a member
    assert (
        admin.put(
            f"/v1/admin/teams/{NOBODY_UUID}/parent", json={"parent_team_id": x}
        ).status_code
        == 404
    )
    assert (
        admin.put(
            f"/v1/admin/teams/{y}/parent", json={"parent_team_id": NOBODY_UUID}
        ).status_code
        == 404
    )
    assert (
        sign_in(stack, other)
        .put(f"/v1/admin/teams/{y}/parent", json={"parent_team_id": None})
        .status_code
        == 404
    )
    assert (
        member.put(
            f"/v1/admin/teams/{y}/parent", json={"parent_team_id": x}
        ).status_code
        == 403
    )

    # null clears the parent and keeps parent_source = admin, so the sync does not add it back
    c = admin.put(f"/v1/admin/teams/{y}/parent", json={"parent_team_id": None})
    assert c.status_code == 200 and c.json()["parent_team_id"] is None
    db = pg_query("SELECT parent_team_id, parent_source FROM teams WHERE id = %s", [y])[
        0
    ]
    assert db["parent_team_id"] is None and db["parent_source"] == "admin"


@pytest.mark.skip(
    reason="needs a mock-entra route: the sync of a team group reads /groups/{id}/owners/microsoft.graph.user, which tests/mock-entra/app.py (T09) does not serve"
)
def test_T40_team_parent_survives_sync(stack, org, pg_query):
    """ADM-014: after the directory sync Y's parent is still X (`parent_source = 'admin'`)."""


def test_T40_manual_role(stack, org, pg_query):
    """IDN-040: a manual role is set (role_source manual, audited), cleared (role_source entra), 404 without a membership."""
    rec, other = make_org(org, "t40-role"), make_org(org, "t40-roleb")
    admin = sign_in(stack, rec)
    dave = sign_in(stack, rec, "member", label="dave")
    only_b = sign_in(stack, other, "member", label="erin")
    pg_query(
        "UPDATE org_memberships SET role_source = 'entra' WHERE org_id = %s AND person_id = %s",
        [rec["id"], dave.person_id],
    )
    r = admin.put(f"/v1/admin/people/{dave.person_id}/role", json={"role": "manager"})
    assert r.status_code == 200, r.text
    assert r.json() == {
        "person_id": dave.person_id,
        "role": "manager",
        "role_source": "manual",
    }
    row = pg_query(
        "SELECT role, role_source FROM org_memberships WHERE org_id = %s AND person_id = %s",
        [rec["id"], dave.person_id],
    )[0]
    assert (row["role"], row["role_source"]) == ("manager", "manual")
    rows = audits(pg_query, rec["id"], "membership.role_set")
    assert len(rows) == 1 and rows[0]["target"] == dave.person_id
    assert rows[0]["details"]["new"] == "manager"
    # idempotent
    admin.put(f"/v1/admin/people/{dave.person_id}/role", json={"role": "manager"})
    assert len(audits(pg_query, rec["id"], "membership.role_set")) == 1

    c = admin.put(f"/v1/admin/people/{dave.person_id}/role", json={"role": None})
    assert c.status_code == 200 and c.json()["role_source"] == "entra"
    assert len(audits(pg_query, rec["id"], "membership.role_cleared")) == 1

    assert (
        admin.put(
            f"/v1/admin/people/{dave.person_id}/role", json={"role": "owner"}
        ).status_code
        == 400
    )
    # a person with no membership in this org (only in the other one) is 404
    n = admin.put(f"/v1/admin/people/{only_b.person_id}/role", json={"role": "admin"})
    assert n.status_code == 404 and error_code(n) == "not_found"
    assert (
        dave.put(
            f"/v1/admin/people/{dave.person_id}/role", json={"role": "admin"}
        ).status_code
        == 403
    )


def test_T40_manual_role_survives_sync(stack, org, pg_query, mock_entra):
    """IDN-040: `manager` survives the sync while role_source is manual; after clearing, the next sync applies Entra's role."""
    rec, admin, sync, people = entra_world(stack, org, mock_entra, pg_query, "t40-rs")
    dave = people["u1"]

    def role():
        row = pg_query(
            "SELECT role, role_source FROM org_memberships WHERE org_id = %s AND person_id = %s",
            [rec["id"], dave],
        )[0]
        return row["role"], row["role_source"]

    assert role() == ("member", "entra")
    assert (
        admin.put(f"/v1/admin/people/{dave}/role", json={"role": "manager"}).status_code
        == 200
    )
    sync()
    assert role() == ("manager", "manual")
    assert (
        admin.put(f"/v1/admin/people/{dave}/role", json={"role": None}).status_code
        == 200
    )
    sync()
    assert role() == ("member", "entra")


def test_T40_team_managers(stack, org, pg_query):
    """IDN-041: add a manager (audited), a repeat is 200, Entra rows cannot be removed here, org-scoped, admin only."""
    rec, other = make_org(org, "t40-mgr"), make_org(org, "t40-mgrb")
    y = add_team(pg_query, rec["id"], "Y")
    admin = sign_in(stack, rec)
    dave = sign_in(stack, rec, "member", label="dave")
    erin = sign_in(stack, rec, "member", label="erin")
    outsider = sign_in(stack, other, "member", label="out")
    pg_query(
        "INSERT INTO team_managers (org_id, team_id, person_id, source) VALUES (%s, %s, %s, 'entra')",
        [rec["id"], y, erin.person_id],
    )
    r = admin.post(f"/v1/admin/teams/{y}/managers", json={"person_id": dave.person_id})
    assert r.status_code == 201, r.text
    assert r.json() == {"team_id": y, "person_id": dave.person_id, "source": "manual"}
    again = admin.post(
        f"/v1/admin/teams/{y}/managers", json={"person_id": dave.person_id}
    )
    assert again.status_code == 200
    assert len(audits(pg_query, rec["id"], "team.manager_add")) == 1
    listed = admin.get(f"/v1/admin/teams/{y}/managers").json()["items"]
    assert {(i["person_id"], i["source"]) for i in listed} == {
        (dave.person_id, "manual"),
        (erin.person_id, "entra"),
    }
    assert all(i["display_name"] for i in listed)

    # a person outside the org is 400; an unknown team is 404; another org's admin sees nothing of this team
    bad = admin.post(
        f"/v1/admin/teams/{y}/managers", json={"person_id": outsider.person_id}
    )
    assert bad.status_code == 400 and error_code(bad) == "invalid_request"
    assert admin.get(f"/v1/admin/teams/{NOBODY_UUID}/managers").status_code == 404
    assert sign_in(stack, other).get(f"/v1/admin/teams/{y}/managers").status_code == 404

    # the Entra row cannot be deleted here; the manual one can; an unknown one is 404
    e = admin.delete(f"/v1/admin/teams/{y}/managers/{erin.person_id}")
    assert e.status_code == 409 and error_code(e) == "conflict"
    assert (
        admin.delete(f"/v1/admin/teams/{y}/managers/{dave.person_id}").status_code
        == 204
    )
    assert (
        admin.delete(f"/v1/admin/teams/{y}/managers/{dave.person_id}").status_code
        == 404
    )
    assert len(audits(pg_query, rec["id"], "team.manager_remove")) == 1
    assert (
        dave.post(
            f"/v1/admin/teams/{y}/managers", json={"person_id": dave.person_id}
        ).status_code
        == 403
    )


@pytest.mark.skip(
    reason="needs a mock-entra route: the sync of a team group reads /groups/{id}/owners/microsoft.graph.user, which tests/mock-entra/app.py (T09) does not serve"
)
def test_T40_team_managers_survive_sync(stack, org, pg_query):
    """IDN-041: a manual manager row is kept by the directory sync."""


# ---- identity queue (ADM-005, ADM-006) ---------------------------------------------------------------------------------


def test_T40_identity_resolve_email(stack, org, pg_query):
    """ADM-005: an unmatched email is listed with its commit count; resolve links it, audits it and queues identity_sync."""
    rec, other = make_org(org, "t40-q"), make_org(org, "t40-qb")
    admin, admin_b = sign_in(stack, rec), sign_in(stack, other)
    dave = sign_in(stack, rec, "member", label="dave")
    outsider = sign_in(stack, other, "member", label="out")
    email = f"old-{uuid.uuid4().hex[:8]}@personal.example"
    pg_query(
        "INSERT INTO person_emails (email, person_id, source) VALUES (%s, NULL, 'idp')",
        [email],
    )
    repo = add_repo(pg_query, rec["id"])
    for _ in range(3):
        add_commit(pg_query, rec["id"], repo, email)

    queue = admin.get("/v1/admin/identity-queue").json()
    row = next(e for e in queue["emails"] if e["email"] == email)
    assert row["occurrences"] == 3 and row["source"] == "idp" and row["first_seen_at"]
    # the queue is org-scoped: the other org's data does not contain the email
    assert all(
        e["email"] != email
        for e in admin_b.get("/v1/admin/identity-queue").json()["emails"]
    )
    # a person without a membership here, and an email not in this org's queue, are 404
    body = {"kind": "email", "email": email, "person_id": outsider.person_id}
    assert admin.post("/v1/admin/identity-queue/resolve", json=body).status_code == 404
    gone = {
        "kind": "email",
        "email": "nobody@personal.example",
        "person_id": dave.person_id,
    }
    assert admin.post("/v1/admin/identity-queue/resolve", json=gone).status_code == 404
    assert (
        admin_b.post(
            "/v1/admin/identity-queue/resolve",
            json={"kind": "email", "email": email, "person_id": outsider.person_id},
        ).status_code
        == 404
    )

    ok = admin.post(
        "/v1/admin/identity-queue/resolve",
        json={"kind": "email", "email": email, "person_id": dave.person_id},
    )
    assert ok.status_code == 204, ok.text
    assert pg_query("SELECT person_id FROM person_emails WHERE email = %s", [email])[0][
        "person_id"
    ] == uuid.UUID(dave.person_id)
    assert all(
        e["email"] != email
        for e in admin.get("/v1/admin/identity-queue").json()["emails"]
    )
    rows = audits(pg_query, rec["id"], "identity.resolve")
    assert len(rows) == 1 and rows[0]["target"] == dave.person_id
    assert email not in json.dumps(rows[0]["details"])
    assert (
        pg_query(
            "SELECT count(*) AS n FROM jobs WHERE org_id = %s AND kind = 'identity_sync'",
            [rec["id"]],
        )[0]["n"]
        >= 1
    )
    # idempotent: the same link again changes nothing
    again = admin.post(
        "/v1/admin/identity-queue/resolve",
        json={"kind": "email", "email": email, "person_id": dave.person_id},
    )
    assert again.status_code in (204, 404)
    assert len(audits(pg_query, rec["id"], "identity.resolve")) == 1


def test_T40_identity_resolve_github(stack, org, pg_query):
    """ADM-005, GH-038: a GitHub login is linked with source manual; bots are refused; a second person is a 409."""
    rec = make_org(org, "t40-gh")
    admin = sign_in(stack, rec)
    dave = sign_in(stack, rec, "member", label="dave")
    erin = sign_in(stack, rec, "member", label="erin")
    repo = add_repo(pg_query, rec["id"])
    ids = {}
    for name in ("octo", "robo[bot]"):
        uid = random.randint(10**11, 10**12)
        ids[name] = uid
        login = (
            f"{name}-{uuid.uuid4().hex[:6]}"
            if "[bot]" not in name
            else f"robo-{uuid.uuid4().hex[:6]}[bot]"
        )
        pg_query(
            "INSERT INTO github_accounts (github_user_id, login, person_id) VALUES (%s, %s, NULL)",
            [uid, login],
        )
        pg_query(
            "INSERT INTO pull_requests (id, org_id, repo_id, number, external_id, author_github_user_id, base_ref, head_ref, state, opened_at) "
            "VALUES (gen_random_uuid(), %s, %s, %s, %s, %s, 'main', 'f', 'open', now())",
            [rec["id"], repo, random.randint(1, 10**6), f"pr-{uid}", uid],
        )
    queue = admin.get("/v1/admin/identity-queue").json()
    assert [g["github_user_id"] for g in queue["github"]] == [str(ids["octo"])]
    assert queue["github"][0]["login"].startswith("octo-")

    bot = admin.post(
        "/v1/admin/identity-queue/resolve",
        json={
            "kind": "github",
            "github_user_id": str(ids["robo[bot]"]),
            "person_id": dave.person_id,
        },
    )
    assert bot.status_code == 400 and error_code(bot) == "invalid_request"
    missing = admin.post(
        "/v1/admin/identity-queue/resolve",
        json={"kind": "github", "github_user_id": "1", "person_id": dave.person_id},
    )
    assert missing.status_code == 404

    body = {
        "kind": "github",
        "github_user_id": str(ids["octo"]),
        "person_id": dave.person_id,
    }
    ok = admin.post("/v1/admin/identity-queue/resolve", json=body)
    assert ok.status_code == 204, ok.text
    row = pg_query(
        "SELECT person_id, link_source FROM github_accounts WHERE github_user_id = %s",
        [ids["octo"]],
    )[0]
    assert (str(row["person_id"]), row["link_source"]) == (dave.person_id, "manual")
    assert admin.get("/v1/admin/identity-queue").json()["github"] == []
    assert len(audits(pg_query, rec["id"], "identity.resolve")) == 1
    # the same link twice changes nothing and writes no second audit row
    assert admin.post("/v1/admin/identity-queue/resolve", json=body).status_code == 204
    assert len(audits(pg_query, rec["id"], "identity.resolve")) == 1
    # a link held by someone active is not in the queue any more (404); when the holder is deactivated an admin
    # may replace an automatic link, but not another administrator's manual decision (409), and nothing changes
    other = {**body, "person_id": erin.person_id}
    assert admin.post("/v1/admin/identity-queue/resolve", json=other).status_code == 404
    pg_query("UPDATE people SET active = false WHERE id = %s", [dave.person_id])
    refused = admin.post("/v1/admin/identity-queue/resolve", json=other)
    assert refused.status_code == 409 and error_code(refused) == "conflict"
    row = pg_query(
        "SELECT person_id FROM github_accounts WHERE github_user_id = %s",
        [ids["octo"]],
    )[0]
    assert str(row["person_id"]) == dave.person_id
    pg_query(
        "UPDATE github_accounts SET link_source = 'saml' WHERE github_user_id = %s",
        [ids["octo"]],
    )
    replaced = admin.post("/v1/admin/identity-queue/resolve", json=other)
    assert replaced.status_code == 204, replaced.text
    row = pg_query(
        "SELECT person_id, link_source FROM github_accounts WHERE github_user_id = %s",
        [ids["octo"]],
    )[0]
    assert (str(row["person_id"]), row["link_source"]) == (erin.person_id, "manual")


def test_T40_people_search(stack, org, pg_query):
    """ADM-006: the org's members and external contributors whose name or email contains q; never another org's people."""
    rec, other = make_org(org, "t40-ppl"), make_org(org, "t40-pplb")
    run = uuid.uuid4().hex[:8]

    def person(slug_rec, name):
        return sign_in(
            stack,
            slug_rec,
            "member",
            email=f"{name}@{run}.t40.test",
            name=f"{name.capitalize()} {run}",
        )

    alice = person(rec, "alice")
    alfred = person(rec, "alfred")
    albert = person(other, "albert")
    admin = sign_in(stack, rec, "admin", label="boss")
    found = {
        i["email"]
        for i in admin.get("/v1/admin/people", params={"q": "al"}).json()["items"]
    }
    assert alice.email in found and alfred.email in found
    assert albert.email not in found
    only = admin.get("/v1/admin/people", params={"q": "alice@"}).json()["items"]
    assert [i["email"] for i in only] == [alice.email]
    assert set(only[0]) == {"person_id", "display_name", "email"}
    # case-insensitive, wildcards are literal
    assert any(
        i["email"] == alice.email
        for i in admin.get("/v1/admin/people", params={"q": "ALICE"}).json()["items"]
    )
    assert admin.get("/v1/admin/people", params={"q": "%"}).json()["items"] == []

    # an external contributor (commits in this org, no membership) is listed
    ext = str(uuid.uuid4())
    pg_query(
        "INSERT INTO people (id, display_name, primary_email) VALUES (%s, %s, %s)",
        [ext, f"Alma Extern {run}", f"alma-{run}@elsewhere.test"],
    )
    repo = add_repo(pg_query, rec["id"])
    sha = add_commit(pg_query, rec["id"], repo, f"alma-{run}@elsewhere.test")
    pg_query(
        "UPDATE repo_commits SET author_person_id = %s WHERE org_id = %s AND commit_sha = %s",
        [ext, rec["id"], sha],
    )
    assert [
        i["person_id"]
        for i in admin.get("/v1/admin/people", params={"q": f"alma-{run}"}).json()[
            "items"
        ]
    ] == [ext]
    admin_b = sign_in(stack, other, "admin", label="chief")
    assert (
        admin_b.get("/v1/admin/people", params={"q": f"alma-{run}"}).json()["items"]
        == []
    )
    assert len(admin.get("/v1/admin/people", params={"q": ""}).json()["items"]) <= 20


# ---- production config (ADM-007) ---------------------------------------------------------------------------------------


def test_T40_production_config_validation(stack, org, pg_query):
    """ADM-007, PRD-001: invalid provider or params are 400 (nothing written); a valid override is saved, audited, org-scoped."""
    rec, other = make_org(org, "t40-prod"), make_org(org, "t40-prodb")
    alpha = add_repo(pg_query, rec["id"], f"acme/alpha-{uuid.uuid4().hex[:8]}")
    foreign = add_repo(pg_query, other["id"])
    admin = sign_in(stack, rec)
    empty = admin.get("/v1/admin/production-config")
    assert empty.status_code == 200 and empty.json() == {"default": None, "repos": []}

    no_pattern = admin.put(
        "/v1/admin/production-config",
        json={"repo_id": alpha, "provider": "release_tag", "params": {}},
    )
    assert no_pattern.status_code == 400 and error_code(no_pattern) == "invalid_request"
    assert (
        admin.put(
            "/v1/admin/production-config",
            json={"repo_id": alpha, "provider": "foo", "params": {}},
        ).status_code
        == 400
    )
    assert (
        admin.put(
            "/v1/admin/production-config",
            json={
                "repo_id": None,
                "provider": "branch",
                "params": {"branch": "bad..name"},
            },
        ).status_code
        == 400
    )
    assert pg_query(
        "SELECT count(*) AS n FROM repo_production_config WHERE org_id = %s",
        [rec["id"]],
    ) == [{"n": 0}]
    assert audits(pg_query, rec["id"], "production_config.set") == []

    ok = admin.put(
        "/v1/admin/production-config",
        json={
            "repo_id": alpha,
            "provider": "release_tag",
            "params": {"tag_pattern": "v*"},
        },
    )
    assert ok.status_code == 200, ok.text
    assert ok.json()["provider"] == "release_tag" and ok.json()["params"] == {
        "tag_pattern": "v*"
    }
    default = admin.put(
        "/v1/admin/production-config",
        json={"repo_id": None, "provider": "branch", "params": {"branch": "release"}},
    )
    assert default.status_code == 200
    got = admin.get("/v1/admin/production-config").json()
    assert got["default"] == {"provider": "branch", "params": {"branch": "release"}}
    assert [(r["repo_id"], r["provider"], r["params"]) for r in got["repos"]] == [
        (alpha, "release_tag", {"tag_pattern": "v*"})
    ]
    assert got["repos"][0]["repo_full_name"].startswith("acme/alpha-")
    assert len(audits(pg_query, rec["id"], "production_config.set")) == 2
    # idempotent: the same row again writes nothing new
    admin.put(
        "/v1/admin/production-config",
        json={
            "repo_id": alpha,
            "provider": "release_tag",
            "params": {"tag_pattern": "v*"},
        },
    )
    assert len(audits(pg_query, rec["id"], "production_config.set")) == 2
    # a change updates the one row
    admin.put(
        "/v1/admin/production-config",
        json={"repo_id": alpha, "provider": "github_deployments", "params": {}},
    )
    assert pg_query(
        "SELECT count(*) AS n FROM repo_production_config WHERE org_id = %s AND repo_id = %s",
        [rec["id"], alpha],
    ) == [{"n": 1}]
    # org scope: another org's repo is 404 and its config is invisible here
    assert (
        admin.put(
            "/v1/admin/production-config",
            json={"repo_id": foreign, "provider": "github_deployments", "params": {}},
        ).status_code
        == 404
    )
    assert sign_in(stack, other).get("/v1/admin/production-config").json() == {
        "default": None,
        "repos": [],
    }


# ---- audit log (ADM-012, PLT-020) --------------------------------------------------------------------------------------


def test_T40_audit_log(stack, org, pg_query):
    """ADM-012: three admin actions come back newest first; action, actor, time range and cursor filters work; org-scoped."""
    rec, other = make_org(org, "t40-aud"), make_org(org, "t40-audb")
    admin, second = sign_in(stack, rec), sign_in(stack, rec, "admin", label="second")
    admin.put("/v1/admin/settings/min_team_size", json={"value": 6})
    admin.put("/v1/admin/settings/personal_key_days", json={"value": 30})
    second.post(
        "/v1/admin/agent-identities",
        json={
            "match_kind": "login",
            "pattern": f"a{uuid.uuid4().hex[:6]}[bot]",
            "agent": "a",
        },
    )
    sign_in(stack, other).put("/v1/admin/settings/min_team_size", json={"value": 3})

    r = admin.get("/v1/admin/audit-log")
    assert r.status_code == 200, r.text
    body = r.json()
    actions = [i["action"] for i in body["items"]]
    assert actions == [
        "agent_identity.create",
        "settings.personal_key_days",
        "settings.min_team_size",
    ]
    assert body["next_cursor"] is None
    first = body["items"][0]
    assert set(first) == {
        "at",
        "actor_person_id",
        "actor_name",
        "action",
        "target",
        "details",
    }
    assert first["actor_person_id"] == second.person_id and first["actor_name"]
    assert [i["at"] for i in body["items"]] == sorted(
        (i["at"] for i in body["items"]), reverse=True
    )

    only = admin.get(
        "/v1/admin/audit-log", params={"action": "settings.min_team_size"}
    ).json()["items"]
    assert [i["action"] for i in only] == ["settings.min_team_size"] and only[0][
        "details"
    ] == {"old": 5, "new": 6}
    by_actor = admin.get(
        "/v1/admin/audit-log", params={"actor": second.person_id}
    ).json()["items"]
    assert [i["action"] for i in by_actor] == ["agent_identity.create"]

    # paging by cursor visits every row once
    seen, cursor = [], None
    for _ in range(5):
        page = admin.get(
            "/v1/admin/audit-log",
            params={"limit": 1, **({"cursor": cursor} if cursor else {})},
        ).json()
        seen += [i["action"] for i in page["items"]]
        cursor = page["next_cursor"]
        if cursor is None:
            break
    assert seen == actions

    # time range: everything is before tomorrow and nothing before the year 2000
    assert (
        len(
            admin.get(
                "/v1/admin/audit-log", params={"to": "2100-01-01T00:00:00Z"}
            ).json()["items"]
        )
        == 3
    )
    assert (
        admin.get("/v1/admin/audit-log", params={"to": "2000-01-01T00:00:00Z"}).json()[
            "items"
        ]
        == []
    )
    assert (
        len(
            admin.get(
                "/v1/admin/audit-log", params={"from": "2000-01-01T00:00:00Z"}
            ).json()["items"]
        )
        == 3
    )
    assert (
        admin.get("/v1/admin/audit-log", params={"cursor": "not-a-cursor"}).status_code
        == 400
    )
    assert admin.get("/v1/admin/audit-log", params={"limit": 0}).status_code == 400

    # the other org's row is not here, and ours is not there
    theirs = sign_in(stack, other).get("/v1/admin/audit-log").json()["items"]
    assert [i["action"] for i in theirs] == ["settings.min_team_size"]
    assert theirs[0]["details"] == {"old": 5, "new": 3}


# ---- OTel page (needs T47) -------------------------------------------------------------------------------------------


def test_T40_otel_page_routes(stack, org):
    """ADM-009 (page): the routes the /admin/otel page calls answer for a platform operator, and an org admin without a platform role gets 403."""
    rec = make_org(org, "t40-otel")
    operator = stack.session(f"{uniq('op')}@t40.test", platform_role="operator")
    listed = operator.get("/v1/platform/otel-sources")
    assert listed.status_code == 200 and isinstance(listed.json()["items"], list)
    body = {
        "allow_list": {
            "resource": ["service.name"],
            "metrics": [],
            "logs": [],
            "traces": [],
            "keep_log_body": False,
        },
        "person_attribute": "user.email",
        "cost_source": "otel",
    }
    unknown = operator.post(
        f"/v1/platform/otel-sources/{uniq('never-seen')}/onboard", json=body
    )
    assert unknown.status_code == 404
    admin = sign_in(stack, rec)
    assert admin.get("/v1/platform/otel-sources").status_code == 403
    assert (
        admin.post("/v1/platform/otel-sources/codex-cli/onboard", json=body).status_code
        == 403
    )


# ---- review round 1 (R1 to R12) --------------------------------------------------------------------------------------


def test_T40_resolve_refused_when_another_org_has_the_email(stack, org, pg_query):
    """R1, ADM-005: an email or GitHub login that also appears in another org's data is 409 for an org admin; a platform superuser may resolve it."""
    a, b = make_org(org, "t40-xa"), make_org(org, "t40-xb")
    admin = sign_in(stack, a)
    dave = sign_in(stack, a, "member", label="dave")
    superuser = sign_in(stack, a, "member", platform_role="superuser")
    email = f"shared-{uuid.uuid4().hex[:8]}@personal.example"
    pg_query(
        "INSERT INTO person_emails (email, person_id, source) VALUES (%s, NULL, 'idp')",
        [email],
    )
    for rec in (a, b):
        add_commit(pg_query, rec["id"], add_repo(pg_query, rec["id"]), email)
    body = {"kind": "email", "email": email, "person_id": dave.person_id}
    r = admin.post("/v1/admin/identity-queue/resolve", json=body)
    assert r.status_code == 409 and error_code(r) == "conflict", r.text
    assert (
        pg_query("SELECT person_id FROM person_emails WHERE email = %s", [email])[0][
            "person_id"
        ]
        is None
    )
    assert audits(pg_query, a["id"], "identity.resolve") == []
    ok = superuser.post("/v1/admin/identity-queue/resolve", json=body)
    assert ok.status_code == 204, ok.text
    assert (
        str(
            pg_query("SELECT person_id FROM person_emails WHERE email = %s", [email])[
                0
            ]["person_id"]
        )
        == dave.person_id
    )

    uid = random.randint(10**11, 10**12)
    pg_query(
        "INSERT INTO github_accounts (github_user_id, login, person_id) VALUES (%s, %s, NULL)",
        [uid, f"shared-{uuid.uuid4().hex[:6]}"],
    )
    for rec in (a, b):
        pg_query(
            "INSERT INTO pull_requests (id, org_id, repo_id, number, external_id, author_github_user_id, base_ref, head_ref, state, opened_at) "
            "VALUES (gen_random_uuid(), %s, %s, 1, %s, %s, 'main', 'f', 'open', now())",
            [rec["id"], add_repo(pg_query, rec["id"]), f"pr-{uuid.uuid4()}", uid],
        )
    gh = {"kind": "github", "github_user_id": str(uid), "person_id": dave.person_id}
    refused = admin.post("/v1/admin/identity-queue/resolve", json=gh)
    assert refused.status_code == 409 and error_code(refused) == "conflict"
    assert (
        pg_query(
            "SELECT person_id FROM github_accounts WHERE github_user_id = %s", [uid]
        )[0]["person_id"]
        is None
    )
    assert (
        superuser.post("/v1/admin/identity-queue/resolve", json=gh).status_code == 204
    )


def test_T40_resolve_relink_is_one_audit_row(stack, org, pg_query):
    """R6: replacing a deactivated person's automatic link writes one identity.resolve row (actor = the admin) holding the relink, and no identity_relink row."""
    rec = make_org(org, "t40-relink")
    admin = sign_in(stack, rec)
    dave = sign_in(stack, rec, "member", label="dave")
    erin = sign_in(stack, rec, "member", label="erin")
    uid = random.randint(10**11, 10**12)
    pg_query(
        "INSERT INTO github_accounts (github_user_id, login, person_id, link_source) VALUES (%s, %s, %s, 'saml')",
        [uid, f"relink-{uuid.uuid4().hex[:6]}", dave.person_id],
    )
    pg_query("UPDATE people SET active = false WHERE id = %s", [dave.person_id])
    r = admin.post(
        "/v1/admin/identity-queue/resolve",
        json={
            "kind": "github",
            "github_user_id": str(uid),
            "person_id": erin.person_id,
        },
    )
    assert r.status_code == 204, r.text
    rows = pg_query(
        "SELECT action, actor_person_id, details FROM audit_log WHERE org_id = %s AND action IN ('identity.resolve', 'identity_relink')",
        [rec["id"]],
    )
    assert [x["action"] for x in rows] == ["identity.resolve"]
    assert str(rows[0]["actor_person_id"]) == admin.person_id
    assert rows[0]["details"]["relinked_from"] == dave.person_id


def test_T40_last_admin_cannot_be_removed(stack, org, pg_query):
    """R7, IDN-040: a role change that would leave the org with no admin is 409, self-demotion included."""
    rec = make_org(org, "t40-last")
    admin = sign_in(stack, rec)
    other = sign_in(stack, rec, "member", label="second")
    r = admin.put(f"/v1/admin/people/{admin.person_id}/role", json={"role": "member"})
    assert r.status_code == 409 and error_code(r) == "conflict", r.text
    assert (
        admin.put(
            f"/v1/admin/people/{other.person_id}/role", json={"role": "admin"}
        ).status_code
        == 200
    )
    assert (
        admin.put(
            f"/v1/admin/people/{admin.person_id}/role", json={"role": "member"}
        ).status_code
        == 200
    )
    again = other.put(
        f"/v1/admin/people/{other.person_id}/role", json={"role": "manager"}
    )
    assert again.status_code == 409


def test_T40_audit_bad_cursor_and_csrf(stack, org):
    """R4, R11: a cursor with a bad timestamp is 400; an admin PUT without X-Requested-With is 403."""
    import base64

    rec = make_org(org, "t40-cur")
    admin = sign_in(stack, rec)
    bad = (
        base64.urlsafe_b64encode(
            json.dumps({"at": "garbage", "id": NOBODY_UUID}).encode()
        )
        .decode()
        .rstrip("=")
    )
    r = admin.get("/v1/admin/audit-log", params={"cursor": bad})
    assert r.status_code == 400 and error_code(r) == "invalid_request"
    no_header = admin.client.put(
        stack.base_url + "/v1/admin/settings/min_team_size", json={"value": 6}
    )
    assert no_header.status_code == 403


def test_T40_org_key_delete_setting(stack, org, pg_query):
    """R11: an org key with admin:settings can DELETE a setting (audited, actor NULL)."""
    rec = make_org(org, "t40-keydel")
    admin = sign_in(stack, rec)
    admin.put("/v1/admin/settings/min_team_size", json={"value": 8})
    made = admin.post(
        "/v1/api-keys",
        json={"name": "t40", "principal_type": "service", "scopes": ["admin:settings"]},
    )
    d = stack.client.delete(
        stack.base_url + "/v1/admin/settings/min_team_size",
        headers={"X-API-Key": made.json()["key"]},
    )
    assert d.status_code == 204, d.text
    assert setting(admin, "min_team_size") == 5
    rows = audits(pg_query, rec["id"], "settings.min_team_size")
    assert (
        rows[-1]["actor_person_id"] is None
        and rows[-1]["details"]["api_key_id"] == made.json()["id"]
    )


def test_T40_admin_teams_list(stack, org, pg_query):
    """R2: GET /v1/admin/teams lists every team of the org (no min_team_size filter) with source and parent_source; org-scoped; admins only."""
    rec, other = make_org(org, "t40-tl"), make_org(org, "t40-tlb")
    x = add_team(pg_query, rec["id"], "X")
    y = add_team(pg_query, rec["id"], "Y", parent=x)
    pg_query(
        "UPDATE teams SET source = 'manual', parent_source = 'admin' WHERE id = %s", [y]
    )
    add_team(pg_query, other["id"], "Elsewhere")
    member = sign_in(stack, rec, "member", label="m")
    pg_query(
        "INSERT INTO team_members (org_id, team_id, person_id) VALUES (%s, %s, %s)",
        [rec["id"], y, member.person_id],
    )
    admin = sign_in(stack, rec)
    r = admin.get("/v1/admin/teams")
    assert r.status_code == 200, r.text
    items = {i["name"]: i for i in r.json()["items"]}
    assert set(items) == {"X", "Y"}
    assert items["Y"] == {
        "team_id": y,
        "name": "Y",
        "parent_team_id": x,
        "parent_source": "admin",
        "source": "manual",
        "member_count": 1,
    }
    assert (
        items["X"]["source"] == "entra"
        and items["X"]["parent_team_id"] is None
        and items["X"]["member_count"] == 0
    )
    assert member.get("/v1/admin/teams").status_code == 403


def test_T40_identity_queue_is_capped(stack, org, pg_query):
    """R9: the queue lists at most 500 emails, the most frequent first."""
    rec = make_org(org, "t40-cap")
    run = uuid.uuid4().hex[:8]
    repo = add_repo(pg_query, rec["id"])
    pg_query(
        "INSERT INTO person_emails (email, person_id, source) SELECT 'cap' || g || '-' || %s || '@personal.example', NULL, 'idp' FROM generate_series(1, 505) g",
        [run],
    )
    pg_query(
        "INSERT INTO repo_commits (org_id, repo_id, commit_sha, author_email, tracking) "
        "SELECT %s, %s, md5(g::text || %s) || 'abcdefab', 'cap' || g || '-' || %s || '@personal.example', 'untracked' FROM generate_series(1, 505) g",
        [rec["id"], repo, run, run],
    )
    pg_query(
        "INSERT INTO repo_commits (org_id, repo_id, commit_sha, author_email, tracking) "
        "SELECT %s, %s, md5('extra' || g::text || %s) || 'abcdefab', 'cap505-' || %s || '@personal.example', 'untracked' FROM generate_series(1, 3) g",
        [rec["id"], repo, run, run],
    )
    admin = sign_in(stack, rec)
    emails = admin.get("/v1/admin/identity-queue").json()["emails"]
    assert len(emails) == 500
    assert (
        emails[0]["email"] == f"cap505-{run}@personal.example"
        and emails[0]["occurrences"] == 4
    )


def test_T40_pattern_caps(stack, org):
    """R12: prompt_exclusion_patterns takes at most 200 patterns of at most 2048 characters."""
    rec = make_org(org, "t40-pcap")
    admin = sign_in(stack, rec)
    key = "/v1/admin/settings/prompt_exclusion_patterns"
    assert (
        admin.put(key, json={"value": [f"*/p{i}/*" for i in range(201)]}).status_code
        == 400
    )
    assert admin.put(key, json={"value": ["a" * 2049]}).status_code == 400
    assert (
        admin.put(key, json={"value": [f"*/p{i}/*" for i in range(200)]}).status_code
        == 200
    )

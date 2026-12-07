"""T47 end-to-end tests: the platform API through the real api and worker (docs/tasks/T47-platform-admin.md).

Requirement IDs: ORG-001, ORG-009, ORG-011, ORG-012, ORG-013, IDN-042, ADM-009, OTL-014.

Every test signs in with fresh sessions (`stack.session`, never the cached `stack.admin`) and removes what it creates, so the
shared default org and the deployment settings are as they were. Two halves cannot run on a shared stack and are covered by the
integration tests of the same task (`server/packages/api/test/t47_platform.int.test.ts`, own database):
removing the only superuser grant (it would delete the grants of other tests' people) and `PLATFORM_DATA_ACCESS=none` (a
deployment-wide switch). `PLATFORM_DATA_ACCESS=full` is the stack's value, which this file asserts through the overview.
"""

import os
import uuid

import pytest
from lib.orgs import delete_org

# ---- helpers -----------------------------------------------------------------------------------------------------------


def uniq(label="x"):
    return f"{label}-{uuid.uuid4().hex[:8]}"


def error_code(response):
    return response.json()["error"]["code"]


def platform_session(stack, role, label=None, **extra):
    """A fresh web session with a manual grant of `role` for every org (dev login)."""
    return stack.session(f"{uniq(label or role)}@t47.test", platform_role=role, **extra)


@pytest.fixture
def made_orgs():
    """Orgs created through the API: removed with every row that carries their id at teardown."""
    ids = []
    yield ids
    for org_id in ids:
        delete_org(os.environ["MIGRATE_DATABASE_URL"], org_id)


def create_org(session, made_orgs, label="t47"):
    slug = uniq(label).lower()
    r = session.post("/v1/platform/orgs", json={"name": f"Org {slug}", "slug": slug})
    assert r.status_code == 201, r.text
    made_orgs.append(r.json()["id"])
    return r.json()


# ---- orgs (ORG-001) ----------------------------------------------------------------------------------------------------


def test_T47_create_org(stack, pg_query, made_orgs):
    """ORG-001: 201 with the slug; the schedules of the default org are copied; no teams; a repeat slug is 409; audited with org NULL."""
    su = platform_session(stack, "superuser")
    created = create_org(su, made_orgs, "t47-create")
    assert created["slug"].startswith("t47-create") and created["is_default"] is False
    mine = pg_query(
        "SELECT name, interval_seconds FROM job_schedules WHERE org_id = %s ORDER BY name",
        [created["id"]],
    )
    default = pg_query(
        "SELECT name, interval_seconds FROM job_schedules WHERE org_id = (SELECT id FROM orgs WHERE is_default) ORDER BY name"
    )
    assert mine and mine == default
    assert pg_query("SELECT 1 FROM teams WHERE org_id = %s", [created["id"]]) == []
    dup = su.post("/v1/platform/orgs", json={"name": "Again", "slug": created["slug"]})
    assert dup.status_code == 409 and error_code(dup) == "conflict"
    rows = pg_query(
        "SELECT org_id, actor_person_id FROM audit_log WHERE action = 'org.create' AND target = %s",
        [created["id"]],
    )
    assert len(rows) == 1 and rows[0]["org_id"] is None
    assert str(rows[0]["actor_person_id"]) == su.person_id
    # the stack runs OTEL_AUTHENTICATOR=proxy, so a second org is allowed; the 409 for other modes is an integration test
    renamed = su.request(
        "PATCH", f"/v1/platform/orgs/{created['id']}", json={"name": "Renamed"}
    )
    assert renamed.status_code == 200 and renamed.json()["name"] == "Renamed"


# ---- roles (ORG-009) ---------------------------------------------------------------------------------------------------


def test_T47_role_checks(stack, org):
    """ORG-009: an operator is refused on roles and overview, an analyst on setup, a member and an org admin everywhere."""
    rec = org(uniq("t47-roles").lower())
    operator = platform_session(stack, "operator")
    analyst = platform_session(stack, "analyst")
    superuser = platform_session(stack, "superuser")
    admin = stack.session(
        f"{uniq('admin')}@t47.test",
        orgs=[{"slug": rec["slug"], "role": "admin"}],
        home=rec["slug"],
    )
    member = stack.session(
        f"{uniq('member')}@t47.test",
        orgs=[{"slug": rec["slug"], "role": "member"}],
        home=rec["slug"],
    )
    assert operator.get("/v1/platform/roles").status_code == 403
    assert operator.get("/v1/platform/overview").status_code == 403
    assert operator.get("/v1/platform/orgs").status_code == 200
    assert operator.get("/v1/platform/health").status_code == 200
    assert analyst.get("/v1/platform/orgs").status_code == 403
    assert analyst.get("/v1/platform/settings").status_code == 403
    assert analyst.get("/v1/platform/health").status_code == 200
    assert analyst.get("/v1/platform/overview").status_code == 200
    assert superuser.get("/v1/platform/roles").status_code == 200
    for who in (admin, member):
        for path in (
            "/v1/platform/orgs",
            "/v1/platform/overview",
            "/v1/platform/health",
            "/v1/platform/roles",
        ):
            assert who.get(path).status_code == 403, path
    assert (
        operator.post(
            "/v1/platform/roles",
            json={"person_id": member.person_id, "role": "analyst"},
        ).status_code
        == 403
    )


def test_T47_last_superuser(stack, pg_query):
    """ORG-009: an env grant and an entra grant cannot be removed (409); a manual grant goes while others remain (204).

    Removing the only superuser grant is 409 too, but proving it needs a deployment with no other superuser: see the
    integration test `test_T47_last_superuser` (own database)."""
    su = platform_session(stack, "superuser")
    env_person = stack.session(f"{uniq('env')}@t47.test")
    entra_person = stack.session(f"{uniq('entra')}@t47.test")
    env_grant, entra_grant = str(uuid.uuid4()), str(uuid.uuid4())
    try:
        pg_query(
            "INSERT INTO platform_role_grants (id, person_id, role, org_ids, source) VALUES (%s, %s, 'superuser', NULL, 'env')",
            [env_grant, env_person.person_id],
        )
        pg_query(
            "INSERT INTO platform_role_grants (id, person_id, role, org_ids, source) VALUES (%s, %s, 'analyst', NULL, 'entra')",
            [entra_grant, entra_person.person_id],
        )
        assert su.delete(f"/v1/platform/roles/{env_grant}").status_code == 409
        assert su.delete(f"/v1/platform/roles/{entra_grant}").status_code == 409
        extra = stack.session(f"{uniq('extra')}@t47.test")
        made = su.post(
            "/v1/platform/roles",
            json={"person_id": extra.person_id, "role": "superuser"},
        )
        assert made.status_code == 201, made.text
        assert su.delete(f"/v1/platform/roles/{made.json()['id']}").status_code == 204
        assert su.delete(f"/v1/platform/roles/{made.json()['id']}").status_code == 404
    finally:
        pg_query(
            "DELETE FROM platform_role_grants WHERE id IN (%s, %s)",
            [env_grant, entra_grant],
        )


# ---- settings (ORG-011) ------------------------------------------------------------------------------------------------


def test_T47_settings_lock(stack, org, pg_query):
    """ORG-011: a locked key refuses the org's PUT with 409 setting_locked and the effective value is the deployment's."""
    rec = org(uniq("t47-lock").lower())
    admin = stack.session(
        f"{uniq('admin')}@t47.test",
        orgs=[{"slug": rec["slug"], "role": "admin"}],
        home=rec["slug"],
    )
    su = platform_session(stack, "superuser")
    key = "join_request_retry_days"
    try:
        assert (
            admin.put(f"/v1/admin/settings/{key}", json={"value": 11}).status_code
            == 200
        )
        bad = su.put(f"/v1/platform/settings/{key}", json={"value": 0, "locked": True})
        assert bad.status_code == 400
        ok = su.put(f"/v1/platform/settings/{key}", json={"value": 45, "locked": True})
        assert ok.status_code == 200, ok.text
        refused = admin.put(f"/v1/admin/settings/{key}", json={"value": 12})
        assert refused.status_code == 409 and error_code(refused) == "setting_locked"
        effective = next(
            i
            for i in admin.get("/v1/admin/settings").json()["items"]
            if i["key"] == key
        )
        assert (
            effective["value"],
            effective["source"],
            effective["locked"],
        ) == (45, "deployment", True)
        listed = next(
            i
            for i in su.get("/v1/platform/settings").json()["items"]
            if i["key"] == key
        )
        assert listed["locked"] is True and listed["overridden_by_orgs"] >= 1
        # unlocking makes the org's own row effective again
        su.put(f"/v1/platform/settings/{key}", json={"value": 45, "locked": False})
        again = next(
            i
            for i in admin.get("/v1/admin/settings").json()["items"]
            if i["key"] == key
        )
        assert (again["value"], again["source"]) == (11, "org")
    finally:
        pg_query("DELETE FROM deployment_settings WHERE key = %s", [key])


# ---- overview (ORG-012) ------------------------------------------------------------------------------------------------


def test_T47_overview_scope(stack, made_orgs):
    """ORG-012: a superuser sees every org; an analyst limited to one org sees only it; a member is 403."""
    su = platform_session(stack, "superuser")
    a = create_org(su, made_orgs, "t47-ov-a")
    b = create_org(su, made_orgs, "t47-ov-b")
    scoped = stack.session(f"{uniq('scoped')}@t47.test")
    granted = su.post(
        "/v1/platform/roles",
        json={"person_id": scoped.person_id, "role": "analyst", "org_ids": [a["id"]]},
    )
    assert granted.status_code == 201, granted.text
    try:
        everyone = {o["org_id"] for o in su.get("/v1/platform/overview").json()["orgs"]}
        assert {a["id"], b["id"]} <= everyone
        mine = scoped.get("/v1/platform/overview").json()["orgs"]
        assert [o["org_id"] for o in mine] == [a["id"]]
        entry = mine[0]
        assert set(entry) == {
            "org_id",
            "slug",
            "name",
            "m01_pct_ai",
            "m03_coverage",
            "m31_seat_cost_usd",
            "members",
            "repos",
            "last_ingest_at",
        }
        assert entry["members"] == 0 and entry["repos"] == 0
        member = stack.session(
            f"{uniq('member')}@t47.test",
            orgs=[{"slug": a["slug"], "role": "member"}],
            home=a["slug"],
        )
        assert member.get("/v1/platform/overview").status_code == 403
    finally:
        su.delete(f"/v1/platform/roles/{granted.json()['id']}")


# ---- OIDC providers (IDN-042) ------------------------------------------------------------------------------------------


def test_T47_oidc_provider_secret(stack, pg_query):
    """IDN-042: an operator adds a provider; GET lists it without the secret; the stored value is sealed; an analyst is refused."""
    operator = platform_session(stack, "operator")
    analyst = platform_session(stack, "analyst")
    pid = uniq("idp").lower()
    try:
        r = operator.post(
            "/v1/platform/oidc-providers",
            json={
                "id": pid,
                "name": "Example",
                "issuer_url": "https://idp.example.com",
                "client_id": "c1",
                "client_secret": "plain-secret-value",
            },
        )
        assert r.status_code == 201, r.text
        assert "plain-secret-value" not in r.text
        listed = operator.get("/v1/platform/oidc-providers")
        assert "plain-secret-value" not in listed.text
        item = next(i for i in listed.json()["items"] if i["id"] == pid)
        assert item["has_secret"] is True and "client_secret" not in item
        stored = pg_query(
            "SELECT client_secret_enc FROM oidc_providers WHERE id = %s", [pid]
        )[0]["client_secret_enc"]
        assert stored is not None and b"plain-secret-value" not in bytes(stored)
        assert analyst.get("/v1/platform/oidc-providers").status_code == 403
        assert (
            analyst.post(
                "/v1/platform/oidc-providers",
                json={
                    "id": uniq("x").lower(),
                    "name": "n",
                    "issuer_url": "https://i.example",
                    "client_id": "c",
                },
            ).status_code
            == 403
        )
    finally:
        pg_query("DELETE FROM oidc_providers WHERE id = %s", [pid])


# ---- OTel onboarding (ADM-009, OTL-014) --------------------------------------------------------------------------------

ALLOW = {
    "resource": ["service.name"],
    "metrics": ["session.id"],
    "logs": ["event.name", "tool_name"],
    "traces": ["session.id"],
    "keep_log_body": False,
}


def test_T47_otel_onboard(stack, org, pg_query):
    """ADM-009, OTL-014: onboarding gives status onboarded, a replay job and a snippet; `prompt` is 400; an org admin is 403."""
    rec = org(uniq("t47-otel").lower())
    service = f"codex-cli-{uuid.uuid4().hex[:6]}"
    operator = platform_session(stack, "operator")
    admin = stack.session(
        f"{uniq('admin')}@t47.test",
        orgs=[{"slug": rec["slug"], "role": "admin"}],
        home=rec["slug"],
    )
    pg_query(
        "INSERT INTO otel_sources (service_name, status, first_seen_at) VALUES (%s, 'pending', now())",
        [service],
    )
    body = {
        "allow_list": ALLOW,
        "person_attribute": "user.email",
        "cost_source": "otel",
    }
    try:
        assert service in {
            i["service_name"]
            for i in operator.get("/v1/platform/otel-sources").json()["items"]
        }
        r = operator.post(f"/v1/platform/otel-sources/{service}/onboard", json=body)
        assert r.status_code == 200, r.text
        item = r.json()
        assert item["status"] == "onboarded" and item["onboarded_at"]
        assert service in item["collector_snippet"]
        replay = pg_query(
            "SELECT org_id FROM jobs WHERE kind = 'otel_quarantine_replay' AND payload->>'service_name' = %s",
            [service],
        )
        assert len(replay) == 1 and replay[0]["org_id"] is None
        bad = {**body, "allow_list": {**ALLOW, "logs": ["event.name", "prompt"]}}
        refused = operator.post(
            f"/v1/platform/otel-sources/{service}/onboard", json=bad
        )
        assert refused.status_code == 400 and error_code(refused) == "invalid_request"
        assert (
            admin.post(
                f"/v1/platform/otel-sources/{service}/onboard", json=body
            ).status_code
            == 403
        )
        assert admin.get("/v1/platform/otel-sources").status_code == 403
    finally:
        pg_query("DELETE FROM jobs WHERE payload->>'service_name' = %s", [service])
        pg_query("DELETE FROM otel_sources WHERE service_name = %s", [service])


# ---- org_remap through the real worker (ORG-013) -----------------------------------------------------------------------


def test_T47_org_remap(stack, wait_for, pg_query, made_orgs):
    """ORG-013: PUT an installation to another org; the worker moves it and its repo rows; the other installation stays."""
    su = platform_session(stack, "superuser")
    target = create_org(su, made_orgs, "t47-remap")
    default = pg_query("SELECT id FROM orgs WHERE is_default")[0]["id"]
    inst, other_inst = str(uuid.uuid4()), str(uuid.uuid4())
    repo, other_repo = str(uuid.uuid4()), str(uuid.uuid4())
    for installation, repository in ((inst, repo), (other_inst, other_repo)):
        pg_query(
            "INSERT INTO git_installations (id, org_id, provider, external_id, account_login) VALUES (%s, %s, 'github', %s, %s)",
            [installation, default, f"t47-{installation}", f"t47-{installation[:8]}"],
        )
        pg_query(
            "INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key, installation_id) "
            "VALUES (%s, %s, 'github', %s, %s, %s, %s, %s)",
            [
                repository,
                default,
                f"t47-{repository}",
                f"t47/{repository[:8]}",
                f"https://github.com/t47/{repository}",
                f"https://github.com/t47/{repository}",
                installation,
            ],
        )
    try:
        listed = su.get("/v1/platform/installations").json()["items"]
        assert next(i for i in listed if i["id"] == inst)["repos"] == 1
        r = su.put(f"/v1/platform/installations/{inst}", json={"org_id": target["id"]})
        assert r.status_code == 202, r.text
        wait_for(
            lambda: (
                str(
                    pg_query("SELECT org_id FROM repos WHERE id = %s", [repo])[0][
                        "org_id"
                    ]
                )
                == target["id"]
            ),
            timeout=90,
            message="org_remap moved the repo",
        )
        moved = pg_query("SELECT org_id FROM git_installations WHERE id = %s", [inst])[
            0
        ]
        assert str(moved["org_id"]) == target["id"]
        stayed = pg_query("SELECT org_id FROM repos WHERE id = %s", [other_repo])[0]
        assert str(stayed["org_id"]) == str(default)
        audits = pg_query(
            "SELECT org_id FROM audit_log WHERE action = 'org.remap' AND target = %s",
            [inst],
        )
        assert len(audits) == 1 and audits[0]["org_id"] is None
        # the same org again is a no-op (once the job has finished, so that no move is active)
        wait_for(
            lambda: (
                not pg_query(
                    "SELECT 1 FROM jobs WHERE kind = 'org_remap' AND payload->>'installation_id' = %s AND status IN ('queued','running','parked')",
                    [inst],
                )
            ),
            timeout=90,
            message="org_remap finished",
        )
        same = su.put(
            f"/v1/platform/installations/{inst}", json={"org_id": target["id"]}
        )
        assert same.status_code == 200 and same.json()["status"] == "unchanged"
    finally:
        pg_query(
            "DELETE FROM jobs WHERE kind = 'org_remap' AND payload->>'installation_id' = %s",
            [inst],
        )
        pg_query("DELETE FROM repos WHERE id = %s", [other_repo])
        pg_query("DELETE FROM git_installations WHERE id = %s", [other_inst])
        # the moved rows go with the target org's cleanup (delete_org removes every row that carries its id)
        pg_query("DELETE FROM repos WHERE id = %s", [repo])
        pg_query("DELETE FROM git_installations WHERE id = %s", [inst])

"""T12 end-to-end tests: API keys, scopes, the request org and pending people (task file, test 11; 09 section 8.2)."""

import hashlib
import re
from uuid import uuid4

KEY_SHAPE = re.compile(r"^gai_[0-9A-Za-z]{40}$")


def _email(label):
    return f"{label}-{uuid4().hex[:8]}@acme.test"


def test_T12_personal_key_only_analyze(stack):
    """IDN-029: a personal key holds only analyze:read; the notes upload answers 403 with {"error": ...}."""
    alice = stack.session(_email("alice"))
    created = alice.post(
        "/v1/api-keys", json={"name": "laptop analyze", "principal_type": "personal"}
    )
    assert created.status_code == 201
    key = created.json()["key"]
    response = stack.client.post(
        f"{stack.base_url}/worker/notes/upload", headers={"X-API-Key": key}, json={}
    )
    assert response.status_code == 403
    assert isinstance(response.json()["error"], str)


def test_T12_key_lifecycle_and_storage(stack, pg_query):
    """IDN-023, IDN-024, IDN-025, IDN-026: keys are shown once, stored as a 64-character hash with an 8-character prefix."""
    alice = stack.session(_email("alice"))
    created = alice.post(
        "/v1/api-keys", json={"name": "laptop analyze", "principal_type": "personal"}
    )
    assert created.status_code == 201
    body = created.json()
    key = body["key"]
    assert KEY_SHAPE.match(key)
    assert body["scopes"] == ["analyze:read"]
    assert body["key_prefix"] == key[4:12]

    listed = alice.get("/v1/api-keys")
    assert listed.status_code == 200
    mine = [k for k in listed.json() if k["id"] == body["id"]]
    assert len(mine) == 1
    assert "key" not in mine[0] and "key_hash" not in mine[0]
    assert key not in listed.text

    stored = pg_query(
        "SELECT key_prefix, key_hash, length(key_hash) AS n FROM api_keys WHERE id = %s",
        [body["id"]],
    )
    assert stored[0]["n"] == 64
    assert len(stored[0]["key_prefix"]) == 8
    assert stored[0]["key_hash"] == hashlib.sha256(key.encode()).hexdigest()

    # a member cannot create an org key; an admin can, and the key is shown once
    refused = alice.post(
        "/v1/api-keys",
        json={"name": "ci", "principal_type": "ci", "scopes": ["deployments:write"]},
    )
    assert refused.status_code == 403
    assert refused.json()["error"]["code"] == "forbidden"
    made = stack.admin.post(
        "/v1/api-keys",
        json={"name": "ci", "principal_type": "ci", "scopes": ["deployments:write"]},
    )
    assert made.status_code == 201
    assert KEY_SHAPE.match(made.json()["key"])
    assert (
        stack.admin.post(
            "/v1/api-keys",
            json={
                "name": "ci",
                "principal_type": "ci",
                "scopes": ["deployments:write", "bogus"],
            },
        ).status_code
        == 400
    )
    everything = stack.admin.get("/v1/api-keys", params={"all": "true"})
    assert everything.status_code == 200
    row = next(k for k in everything.json() if k["id"] == made.json()["id"])
    assert row["key_prefix"] == made.json()["key"][4:12]
    assert "key" not in row

    # revoking: owner only (or an admin); twice is still 204
    other = stack.session(_email("bob"))
    assert other.delete(f"/v1/api-keys/{body['id']}").status_code == 403
    assert alice.delete(f"/v1/api-keys/{body['id']}").status_code == 204
    assert alice.delete(f"/v1/api-keys/{body['id']}").status_code == 204
    after = pg_query("SELECT revoked_at FROM api_keys WHERE id = %s", [body["id"]])
    assert after[0]["revoked_at"] is not None


def test_T12_org_header_and_pending(stack, org):
    """ORG-003, ORG-020: X-Gitai-Org needs access to the org; a pending person gets 403 pending_approval."""
    other = org("t12-globex", directory_source="manual")
    me = stack.session(_email("erin"))
    home = me.get("/v1/session").json()["org"]["slug"]
    assert me.get("/v1/api-keys", headers={"X-Gitai-Org": home}).status_code == 200
    refused = me.get("/v1/api-keys", headers={"X-Gitai-Org": other["slug"]})
    assert refused.status_code == 403
    assert refused.json()["error"]["code"] == "org_forbidden"

    pat = stack.session(_email("pat"), orgs=[], pending_org=other["slug"])
    info = pat.get("/v1/session")
    assert info.status_code == 200
    assert info.json()["pending"] is True
    blocked = pat.get("/v1/api-keys")
    assert blocked.status_code == 403
    assert blocked.json()["error"]["code"] == "pending_approval"
    assert pat.post("/auth/logout").status_code == 204
    assert pat.get("/v1/session").status_code == 401


def test_T12_bearer_alone_is_not_a_web_session(stack):
    """IDN-033: /v1/session takes the session cookie only; a bearer or an API key is 401."""
    stack.client.cookies.clear()
    response = stack.client.get(
        f"{stack.base_url}/v1/session",
        headers={"Authorization": "Bearer gat_nothing", "X-API-Key": "gai_" + "a" * 40},
    )
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "unauthenticated"

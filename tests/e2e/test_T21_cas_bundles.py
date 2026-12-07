"""T21 end-to-end tests: the CAS and bundle endpoints, dormant in the pinned client (05 sections 6 and 7).

Requirement IDs: TRN-009 (CAS upload), TRN-010 (CAS read), TRN-011 (authentication required), TRN-012 (bundles),
PRV-019 (no content in logs), CMP-002 (required response fields), ORG-021 (a pending person's upload is held).
The pinned CLI never calls these routes, so the tests call them over HTTP with a developer's OAuth bearer, the way
another CLI version would.
"""

import base64
import hashlib
import hmac
import json
import os
from email.utils import formatdate
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
import pytest

# a fixed marker, so the Definition-of-done scan can grep the api and worker logs for it after the run
LOG_MARKER = "T21-LOG-MARKER-7c1e5b90"


def _email(label):
    return f"{label}-{uuid4().hex[:8]}@acme.test"


def _token(dev):
    """The access token the CLI stores after login (the same file T11's tests read)."""
    return json.loads((dev.home / ".git-ai" / "internal" / "credentials").read_text())[
        "access_token"
    ]


def _auth(dev):
    return {"Authorization": f"Bearer {_token(dev)}"}


def _canonical(content):
    """RFC 8785 for the plain content these tests use (ASCII keys, small integers, strings)."""
    return json.dumps(
        content, sort_keys=True, separators=(",", ":"), ensure_ascii=False
    )


def _obj(content, metadata=None):
    digest = hashlib.sha256(_canonical(content).encode()).hexdigest()
    return {
        "hash": digest,
        "content": content,
        **({"metadata": metadata} if metadata else {}),
    }


def _unique(label):
    return {"messages": [{"role": "user", "text": f"{label}-{uuid4().hex}"}]}


def _upload(stack, dev, objects):
    return stack.client.post(
        f"{stack.base_url}/worker/cas/upload",
        headers=_auth(dev),
        json={"objects": objects},
    )


def _read(stack, dev, hashes):
    return stack.client.get(
        f"{stack.base_url}/worker/cas/",
        headers=_auth(dev),
        params={"hashes": ",".join(hashes)},
    )


def _open_window(dev, slug=None):
    """PRV2: the admin's own access window (via the dev user's web session); the CLI token of the same person shares it."""
    opened = dev.session.post(
        "/v1/admin/person-access",
        json={"reason": "T21 e2e: reading another person's transcript object"},
        headers={"X-Gitai-Org": slug} if slug else {},
    )
    assert opened.status_code == 201, opened.text


def _rows(pg_query, hashes):
    return pg_query(
        "SELECT hash, org_id::text AS org_id, uploaded_by::text AS uploaded_by, blob_key, size_bytes, metadata "
        "FROM cas_objects WHERE hash = ANY(%s) ORDER BY hash",
        (list(hashes),),
    )


def _blob_exists(container, key):
    """HEAD of a blob in Azurite with the account's shared key (the runner has the connection string; nothing else reaches the blobs)."""
    parts = dict(
        p.split("=", 1)
        for p in os.environ["BLOB_CONNECTION_STRING"].strip(";").split(";")
    )
    account, endpoint = parts["AccountName"], parts["BlobEndpoint"].rstrip("/")
    date, version = formatdate(usegmt=True), "2021-08-06"
    resource = f"/{account}{urlsplit(endpoint).path}/{container}/{key}"
    to_sign = (
        "HEAD\n" + "\n" * 11 + f"x-ms-date:{date}\nx-ms-version:{version}\n" + resource
    )
    signature = base64.b64encode(
        hmac.new(
            base64.b64decode(parts["AccountKey"]), to_sign.encode(), hashlib.sha256
        ).digest()
    ).decode()
    response = httpx.head(
        f"{endpoint}/{container}/{key}",
        headers={
            "x-ms-date": date,
            "x-ms-version": version,
            "Authorization": f"SharedKey {account}:{signature}",
        },
        trust_env=False,
        timeout=30,
    )
    assert response.status_code in (200, 404), response.text
    return response.status_code == 200


def _org_id(pg_query, email):
    return pg_query(
        "SELECT m.org_id::text AS org_id FROM org_memberships m JOIN people p ON p.id = m.person_id "
        "WHERE lower(p.primary_email) = %s ORDER BY m.is_home DESC LIMIT 1",
        (email.lower(),),
    )[0]["org_id"]


@pytest.mark.contract
def test_upload_ok_and_idempotent(stack, dev_user, pg_query):  # TRN-009, CMP-002
    """Two valid objects store; the same upload again changes nothing: one row each, same uploader, blobs present."""
    alice = dev_user(_email("alice"))
    a, b = _obj(_unique("a"), {"source": "e2e"}), _obj(_unique("b"))
    first = _upload(stack, alice, [a, b])
    assert first.status_code == 200, first.text
    body = first.json()
    assert body["success_count"] == 2 and body["failure_count"] == 0
    assert body["results"] == [
        {"hash": a["hash"], "status": "ok"},
        {"hash": b["hash"], "status": "ok"},
    ]
    assert _upload(stack, alice, [a, b]).json() == body
    rows = _rows(pg_query, [a["hash"], b["hash"]])
    assert len(rows) == 2
    by_hash = {r["hash"]: r for r in rows}
    row = by_hash[a["hash"]]
    assert row["blob_key"] == f"cas/{row['org_id']}/{a['hash'][:2]}/{a['hash']}"
    assert row["metadata"] == {"source": "e2e"}
    assert row["size_bytes"] == len(_canonical(a["content"]).encode())
    assert row["uploaded_by"] == dev_user_person_id(pg_query, alice.email)
    assert by_hash[b["hash"]]["metadata"] == {}
    assert _blob_exists("cas", row["blob_key"])


def dev_user_person_id(pg_query, email):
    return pg_query(
        "SELECT id::text AS id FROM people WHERE lower(primary_email) = %s",
        (email.lower(),),
    )[0]["id"]


def test_upload_same_object_other_uploader_keeps_first(
    stack, dev_user, pg_query
):  # TRN-009
    """The same object from a second person is ok and adds no row; `uploaded_by` stays the first uploader."""
    alice, bob = dev_user(_email("alice")), dev_user(_email("bob"))
    o = _obj(_unique("shared"))
    assert _upload(stack, alice, [o]).json()["success_count"] == 1
    assert _upload(stack, bob, [o]).json()["success_count"] == 1
    rows = _rows(pg_query, [o["hash"]])
    assert len(rows) == 1
    assert rows[0]["uploaded_by"] == dev_user_person_id(pg_query, alice.email)


def test_upload_hash_mismatch(stack, dev_user, pg_query):  # TRN-009
    """A wrong hash is an item error in a 200; the valid object next to it is stored."""
    alice = dev_user(_email("alice"))
    good = _obj(_unique("good"))
    bad = {"hash": "0" * 64, "content": _unique("bad")}
    response = _upload(stack, alice, [good, bad])
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["results"][0] == {"hash": good["hash"], "status": "ok"}
    assert body["results"][1] == {
        "hash": "0" * 64,
        "status": "error",
        "error": "hash_mismatch",
    }
    assert (body["success_count"], body["failure_count"]) == (1, 1)
    assert _rows(pg_query, ["0" * 64]) == []


def test_upload_unauthenticated(stack, dev_user):  # TRN-011
    """No credentials is 401 on all three endpoints (a string `error`); a personal key without cas:write is 403 on upload."""
    base = stack.base_url
    for method, path in (
        ("POST", "/worker/cas/upload"),
        ("GET", "/worker/cas/?hashes=" + "a" * 64),
        ("POST", "/api/bundles"),
    ):
        response = stack.client.request(
            method, base + path, json={} if method == "POST" else None
        )
        assert response.status_code == 401, (path, response.text)
        assert isinstance(response.json()["error"], str)
    assert (
        stack.client.post(
            base + "/worker/cas/upload",
            headers={"X-API-Key": "gai_" + "x" * 40},
            json={"objects": []},
        ).status_code
        == 401
    )

    alice = stack.session(_email("alice"))
    created = alice.post(
        "/v1/api-keys", json={"name": "analyze", "principal_type": "personal"}
    )
    assert created.status_code == 201
    forbidden = stack.client.post(
        base + "/worker/cas/upload",
        headers={"X-API-Key": created.json()["key"]},
        json={"objects": []},
    )
    assert forbidden.status_code == 403
    assert isinstance(forbidden.json()["error"], str)
    bundle = stack.client.post(
        base + "/api/bundles",
        headers={"X-API-Key": created.json()["key"]},
        json={"title": "t", "data": {"prompts": {}}},
    )
    assert bundle.status_code == 403


def test_upload_too_many(stack, dev_user, pg_query):  # TRN-009
    """51 objects is 400 `{"error": ...}` and nothing is stored; 50 is accepted."""
    alice = dev_user(_email("alice"))
    objects = [_obj(_unique(f"n{i}")) for i in range(51)]
    response = _upload(stack, alice, objects)
    assert response.status_code == 400, response.text
    assert isinstance(response.json()["error"], str)
    assert _rows(pg_query, [o["hash"] for o in objects]) == []
    ok = _upload(stack, alice, objects[:50])
    assert ok.status_code == 200 and ok.json()["success_count"] == 50


def test_upload_bad_bodies(stack, dev_user):  # TRN-009
    """Not JSON and a missing `objects` list are 400 in the CLI error shape; an empty list is a 200 with zero counts."""
    alice = dev_user(_email("alice"))
    url = f"{stack.base_url}/worker/cas/upload"
    for content in (b"not json", b'{"objects": 5}', b"{}"):
        response = stack.client.post(
            url,
            headers={**_auth(alice), "Content-Type": "application/json"},
            content=content,
        )
        assert response.status_code == 400, (content, response.text)
        assert isinstance(response.json()["error"], str)
    empty = _upload(stack, alice, [])
    assert empty.status_code == 200
    assert empty.json() == {"results": [], "success_count": 0, "failure_count": 0}


def test_read_owner_and_other(stack, dev_user, pg_query):  # TRN-010, PRV-019
    """Alice reads her object; Bob (member) gets `forbidden` and no content; an admin reads it and one audit row is written."""
    alice = dev_user(_email("alice"))
    bob = dev_user(_email("bob"))
    admin = dev_user(_email("admin"), role="admin")
    content = _unique("secret")
    o = _obj(content)
    assert _upload(stack, alice, [o]).status_code == 200

    mine = _read(stack, alice, [o["hash"]])
    assert mine.status_code == 200, mine.text
    assert mine.json() == {
        "results": [{"hash": o["hash"], "status": "ok", "content": content}],
        "success_count": 1,
        "failure_count": 0,
    }

    other = _read(stack, bob, [o["hash"]])
    assert other.status_code == 200, other.text
    assert other.json()["results"] == [
        {"hash": o["hash"], "status": "error", "error": "forbidden"}
    ]
    assert content["messages"][0]["text"] not in other.text

    before = pg_query(
        "SELECT count(*) AS n FROM audit_log WHERE action = 'cas.read' AND target = %s",
        (o["hash"],),
    )[0]["n"]
    assert before == 0
    # PRV2: an admin reads another person's object only inside an access window
    no_window = _read(stack, admin, [o["hash"]])
    assert no_window.json()["results"] == [
        {"hash": o["hash"], "status": "error", "error": "forbidden"}
    ]
    _open_window(admin)
    admin_read = _read(stack, admin, [o["hash"]])
    assert admin_read.status_code == 200, admin_read.text
    assert admin_read.json()["results"][0]["content"] == content
    audits = pg_query(
        "SELECT actor_person_id::text AS actor, details FROM audit_log WHERE action = 'cas.read' AND target = %s",
        (o["hash"],),
    )
    assert len(audits) == 1
    assert audits[0]["actor"] == dev_user_person_id(pg_query, admin.email)
    assert audits[0]["details"] == {"owner": dev_user_person_id(pg_query, alice.email)}
    # reading one's own object, or being refused, writes no audit row
    _read(stack, alice, [o["hash"]])
    _read(stack, bob, [o["hash"]])
    assert (
        len(
            pg_query(
                "SELECT 1 FROM audit_log WHERE action = 'cas.read' AND target = %s",
                (o["hash"],),
            )
        )
        == 1
    )


def test_read_mixed_and_missing(stack, dev_user):  # TRN-010
    """A stored and an unknown hash: 200, ok plus not_found; a hash that is not hex is `invalid_hash`; mixed case works."""
    alice = dev_user(_email("alice"))
    o = _obj(_unique("mix"))
    assert _upload(stack, alice, [o]).status_code == 200
    unknown = hashlib.sha256(uuid4().bytes).hexdigest()
    response = _read(stack, alice, [o["hash"].upper(), unknown, "zz"])
    assert response.status_code == 200, response.text
    body = response.json()
    assert [(r["hash"], r["status"], r.get("error")) for r in body["results"]] == [
        (o["hash"], "ok", None),
        (unknown, "error", "not_found"),
        ("zz", "error", "invalid_hash"),
    ]
    assert (body["success_count"], body["failure_count"]) == (1, 2)


def test_read_all_missing_404(stack, dev_user):  # TRN-010
    """Only unknown hashes: 404 with the empty-results body the client expects; 101 hashes is 400."""
    alice = dev_user(_email("alice"))
    hashes = [hashlib.sha256(uuid4().bytes).hexdigest() for _ in range(2)]
    response = _read(stack, alice, hashes)
    assert response.status_code == 404, response.text
    assert response.json() == {"results": [], "success_count": 0, "failure_count": 2}
    no_slash = stack.client.get(
        f"{stack.base_url}/worker/cas",
        headers=_auth(alice),
        params={"hashes": ",".join(hashes)},
    )
    assert no_slash.status_code == 404
    too_many = _read(
        stack, alice, [hashlib.sha256(uuid4().bytes).hexdigest() for _ in range(101)]
    )
    assert too_many.status_code == 400
    assert isinstance(too_many.json()["error"], str)


def test_cas_two_orgs(stack, org, dev_user, pg_query):  # ORG-005, TRN-010
    """An object belongs to the uploader's home org: another org's member and even its admin read nothing; the same content uploaded there is a row of its own."""
    globex = org(f"globex-{uuid4().hex[:6]}", directory_source="manual")
    alice = dev_user(_email("alice"))
    frank = dev_user(_email("frank"), orgs=[{"slug": globex["slug"], "role": "member"}])
    gina = dev_user(_email("gina"), orgs=[{"slug": globex["slug"], "role": "admin"}])
    o = _obj(_unique("acme-only"))
    assert _upload(stack, alice, [o]).status_code == 200
    for reader in (frank, gina):
        response = _read(stack, reader, [o["hash"]])
        assert response.status_code == 404, response.text
        assert response.json()["results"] == []
    # the same content in Globex: the first upload there is a new row in Globex, readable by its uploader only
    assert _upload(stack, frank, [o]).json()["success_count"] == 1
    rows = _rows(pg_query, [o["hash"]])
    assert len(rows) == 2
    assert {r["org_id"] for r in rows} == {_org_id(pg_query, alice.email), globex["id"]}
    assert _read(stack, frank, [o["hash"]]).json()["results"][0]["status"] == "ok"
    _open_window(
        gina, globex["slug"]
    )  # PRV2: Globex's admin needs a window for another person's object
    assert (
        _read(stack, gina, [o["hash"]]).json()["results"][0]["content"] == o["content"]
    )


def test_service_key_uploads_and_cannot_read(
    stack, dev_user, pg_query
):  # TRN-009, TRN-010
    """An org key with cas:write uploads (uploaded_by is the key); no key reads, however it is scoped."""
    created = stack.admin.post(
        "/v1/api-keys",
        json={"name": "cas e2e", "principal_type": "service", "scopes": ["cas:write"]},
    )
    assert created.status_code == 201, created.text
    key = created.json()
    o = _obj(_unique("by-key"))
    uploaded = stack.client.post(
        f"{stack.base_url}/worker/cas/upload",
        headers={"X-API-Key": key["key"]},
        json={"objects": [o]},
    )
    assert uploaded.status_code == 200, uploaded.text
    assert _rows(pg_query, [o["hash"]])[0]["uploaded_by"] == key["id"]
    read = stack.client.get(
        f"{stack.base_url}/worker/cas/",
        headers={"X-API-Key": key["key"]},
        params={"hashes": o["hash"]},
    )
    assert read.status_code == 200
    assert read.json()["results"] == [
        {"hash": o["hash"], "status": "error", "error": "forbidden"}
    ]


@pytest.mark.contract
def test_bundle_created(stack, dev_user, pg_query):  # TRN-012, CMP-002
    """A bundle is stored under bundles/{org_id}/{id}, with its creator and time; the reply has success, id and url."""
    alice = dev_user(_email("alice"))
    bundle = {
        "title": "Refactor the parser",
        "data": {
            "prompts": {
                "abc123def4567890": {
                    "agent_id": {
                        "tool": "claude",
                        "id": "sess-1",
                        "model": "claude-sonnet-4-5",
                    },
                    "human_author": None,
                    "total_additions": 12,
                }
            },
            "files": {
                "src/a.rs": {
                    "annotations": {"abc123def4567890": [[1, 5], 10]},
                    "diff": "@@ -1 +1 @@\n+x\n",
                    "base_content": "y\n",
                }
            },
        },
    }
    response = stack.client.post(
        f"{stack.base_url}/api/bundles", headers=_auth(alice), json=bundle
    )
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["success"] is True
    public = os.environ.get("PUBLIC_BASE_URL", "https://gitai.localtest.me").rstrip("/")
    assert body["url"] == f"{public}/bundles/{body['id']}"
    org_id = _org_id(pg_query, alice.email)
    assert _blob_exists("cas", f"bundles/{org_id}/{body['id']}")
    # a second post is a second bundle (not deduplicated)
    again = stack.client.post(
        f"{stack.base_url}/api/bundles", headers=_auth(alice), json=bundle
    )
    assert again.status_code == 200 and again.json()["id"] != body["id"]
    # the raw archive keeps what was sent (D52)
    assert (
        pg_query(
            "SELECT count(*) AS n FROM raw_batches WHERE kind = 'bundle' AND org_id = %s",
            (org_id,),
        )[0]["n"]
        >= 2
    )


def test_bundle_empty_title(stack, dev_user):  # TRN-012
    """An empty title, a missing prompts object and a bad body are 400 `{"error": ...}`; a bundle without `files` is fine."""
    alice = dev_user(_email("alice"))
    url = f"{stack.base_url}/api/bundles"
    for bad in (
        {"title": "", "data": {"prompts": {}}},
        {"title": "t", "data": {}},
        {"title": "t"},
    ):
        response = stack.client.post(url, headers=_auth(alice), json=bad)
        assert response.status_code == 400, (bad, response.text)
        assert isinstance(response.json()["error"], str)
    ok = stack.client.post(
        url, headers=_auth(alice), json={"title": "t", "data": {"prompts": {}}}
    )
    assert ok.status_code == 200 and ok.json()["success"] is True


def test_cas_content_stays_out_of_logs(stack, dev_user):  # PRV-019
    """A marker inside uploaded content and bundles is stored and read back; the api-log scan is the DoD command of the task file."""
    alice = dev_user(_email("alice"))
    marker = f"{LOG_MARKER}-{uuid4().hex}"  # unique content per run (the first uploader owns an object), same prefix to grep
    o = _obj({"messages": [{"role": "user", "text": marker}]})
    assert _upload(stack, alice, [o]).status_code == 200
    assert marker in _read(stack, alice, [o["hash"]]).text
    (
        stack.client.post(
            f"{stack.base_url}/api/bundles",
            headers=_auth(alice),
            json={"title": marker, "data": {"prompts": {}}},
        )
    ).raise_for_status()


def test_pending_upload_held(stack, org, pg_query):  # ORG-021
    """A pending person's CAS upload and bundle return 200, land under raw/pending/{person_id}/ and create no cas_objects row; their read is 404."""
    from test_T19_otel_tokens import (
        access_token,
    )  # the real device flow, approved from the pending person's session

    rec = org(f"t21-pend-{uuid4().hex[:6]}", directory_source="manual")
    pending = stack.session(_email("pend"), orgs=[], pending_org=rec["slug"])
    headers = {"Authorization": f"Bearer {access_token(stack, pending)}"}
    o = _obj(_unique("held"))
    uploaded = stack.client.post(
        f"{stack.base_url}/worker/cas/upload", headers=headers, json={"objects": [o]}
    )
    assert uploaded.status_code == 200, uploaded.text
    bundle = stack.client.post(
        f"{stack.base_url}/api/bundles",
        headers=headers,
        json={"title": "held", "data": {"prompts": {}}},
    )
    assert bundle.status_code == 200, bundle.text
    rows = pg_query(
        "SELECT kind, blob_key FROM raw_batches WHERE held_for_person_id = %s ORDER BY kind",
        (pending.person_id,),
    )
    assert [r["kind"] for r in rows] == ["bundle", "cas"]
    assert all(
        r["blob_key"].startswith(f"raw/pending/{pending.person_id}/") for r in rows
    )
    assert _rows(pg_query, [o["hash"]]) == []
    read = stack.client.get(
        f"{stack.base_url}/worker/cas/", headers=headers, params={"hashes": o["hash"]}
    )
    assert read.status_code == 404

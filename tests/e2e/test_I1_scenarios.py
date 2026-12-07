"""I1 scenarios (docs/tasks/I1-identity-notes.md): identity and notes, with the stock git-ai CLI at the pinned commit.

Requirement IDs by test: device login IDN-013, IDN-014, IDN-015, IDN-016, IDN-017, IDN-019; refresh IDN-018, IDN-019; revoked
key IDN-025, IDN-026, IDN-029, NOT-016; cross machine NOT-001, NOT-002, NOT-017, CMP-001, CMP-013; human only NOT-012,
CMP-013; replay NOT-008, NOT-009; note_arrived NOT-013; raw archive NOT-010, NOT-014; web session IDN-009, IDN-011, PRV-001;
logout IDN-038; personal key IDN-029, PLT-012; second provider IDN-042, IDN-044, ORG-016; isolation ORG-003; discover
IDN-043; superuser ORG-025; Azure free OPS-020; health NFR-021; https only CMP-006; org bootstrap PLT-015.
"""

import base64
import gzip
import hashlib
import hmac
import importlib.util
import json
import os
import re
import socket
import subprocess
import threading
import time
from datetime import UTC, datetime, timedelta
from email.utils import formatdate
from pathlib import Path
from uuid import uuid4

import httpx
import pytest
from lib.notes import parse_note

USER_CODE = re.compile(r"^\s+([BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4})\s*$")


def _email(label, domain="acme.test"):
    return f"{label}-{uuid4().hex[:8]}@{domain}"


def _credentials_path(dev):
    return dev.home / ".git-ai" / "internal" / "credentials"


def _credentials(dev):
    return json.loads(_credentials_path(dev).read_text())


def _login(dev, approve):
    """Run `git-ai login`, read the user code it prints, call `approve(code)`, wait for it to finish."""
    process = subprocess.Popen(
        ["git-ai", "login"],
        cwd=dev.home,
        env=dev.env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    watchdog = threading.Timer(120, process.kill)
    watchdog.start()
    try:
        lines, code = [], None
        for line in process.stdout:
            lines.append(line)
            match = USER_CODE.match(line)
            if match:
                code = match.group(1)
                break
        assert code, "git-ai login printed no user code:\n" + "".join(lines)
        approve(code)
        rest = process.stdout.read()
        process.wait(timeout=100)
    finally:
        watchdog.cancel()
        if process.poll() is None:
            process.kill()
    return process.returncode, "".join(lines) + rest, code


def _login_via_device_flow(dev, session):
    def approve(code):
        done = session.post(f"/v1/device/{code}/approve")
        assert done.status_code == 204, done.text

    returncode, output, _ = _login(dev, approve)
    assert returncode == 0, output
    return output


def _tokens(pg_query, email):
    return pg_query(
        "SELECT t.id::text AS id, t.access_hash, t.refresh_hash, t.revoked_at FROM oauth_tokens t "
        "JOIN people p ON p.id = t.person_id WHERE lower(p.primary_email) = %s ORDER BY t.created_at",
        (email,),
    )


def _note_count(pg_query, sha):
    return pg_query("SELECT count(*) AS n FROM notes WHERE commit_sha = %s", (sha,))[0][
        "n"
    ]


# ---- Azurite (SharedKey, hand-signed: the runner has no Azure SDK and tests must not add dependencies) ----------------


def _blob_get(blob_key, container="raw"):
    """GET one blob from Azurite with the well-known development account; the body is gunzipped when it is gzip."""
    settings = dict(
        part.split("=", 1)
        for part in os.environ["BLOB_CONNECTION_STRING"].strip("'").split(";")
        if "=" in part
    )
    account, key = settings["AccountName"], base64.b64decode(settings["AccountKey"])
    endpoint = settings["BlobEndpoint"].rstrip(
        "/"
    )  # http://azurite:10000/devstoreaccount1
    path = f"/{container}/{blob_key}"
    date = formatdate(usegmt=True)
    version = "2021-08-06"
    headers = f"x-ms-date:{date}\nx-ms-version:{version}\n"
    string_to_sign = (
        "GET\n\n\n\n\n\n\n\n\n\n\n\n" + headers + f"/{account}/{account}{path}"
    )
    signature = base64.b64encode(
        hmac.new(key, string_to_sign.encode(), hashlib.sha256).digest()
    ).decode()
    response = httpx.get(
        endpoint + path,
        headers={
            "x-ms-date": date,
            "x-ms-version": version,
            "Authorization": f"SharedKey {account}:{signature}",
        },
        timeout=30,
        trust_env=False,
    )
    return response


def _raw_bytes(response):
    body = response.content
    return gzip.decompress(body) if body[:2] == b"\x1f\x8b" else body


# ---- identity ----------------------------------------------------------------------------------------------------------


def test_I1_device_login(stack, dev_user, pg_query):
    """IDN-015, IDN-016, IDN-017, IDN-019: `git-ai login` with approval over the web API; whoami shows alice; one active token."""
    email = _email("alice")
    dev = dev_user(email, login=False)
    session = stack.session(email, name="Alice")
    output = _login_via_device_flow(dev, session)
    assert "Successfully logged in" in output
    assert email in dev.whoami()
    tokens = _tokens(pg_query, email)
    assert len(tokens) == 1 and tokens[0]["revoked_at"] is None
    stored = _credentials(dev)
    # IDN-017: only hashes are stored, and the raw tokens are nowhere in the row
    assert len(tokens[0]["access_hash"]) == 64 and len(tokens[0]["refresh_hash"]) == 64
    assert stored["refresh_token"] not in json.dumps(tokens)
    assert stored["access_token"] not in json.dumps(tokens)
    assert stored["access_token"].count(".") == 2  # a JWT (IDN-016)
    claims = json.loads(
        base64.urlsafe_b64decode(
            stored["access_token"].split(".")[1]
            + "=" * (-len(stored["access_token"].split(".")[1]) % 4)
        )
    )
    assert email in json.dumps(claims).lower()
    # IDN-019: the access token lives 3600 s
    assert 3500 <= stored["access_token_expires_at"] - time.time() <= 3700


def test_I1_token_refresh(stack, dev_user, bare_remote, clock, pg_query, wait_for):
    """IDN-018, IDN-019: two hours later the stored access token is dead; the CLI refreshes and the upload still works.

    The server clock is set two hours ahead (the access token lasts 3600 s). The CLI decides from its own wall clock, so
    the stored expiry is moved into its past too, exactly what T11's refresh test does: the CLI then refreshes before
    the upload. The refresh token stays the same (no rotation), and the old access token is refused with 401.
    """
    email = _email("refresh")
    dev = dev_user(email)
    remote = bare_remote(f"acme/i1-{uuid4().hex[:8]}")
    repo = dev.clone(remote)
    before = _credentials(dev)
    refresh_hash = _tokens(pg_query, email)[0]["refresh_hash"]
    clock.advance(timedelta(hours=2))
    stored = dict(before, access_token_expires_at=int(time.time()) - 10)
    _credentials_path(dev).write_text(json.dumps(stored))

    sha = dev.commit(repo, "after two hours", {"a.txt": "one\n"})
    dev.push(repo)
    assert dev.wait_note_server(sha)  # the upload went through with a refreshed token

    def refreshed():
        current = _credentials(dev)
        return current if current["access_token"] != before["access_token"] else None

    after = wait_for(
        refreshed, timeout=60, message="the CLI did not refresh its access token"
    )
    assert after["refresh_token"] == before["refresh_token"]  # not rotated (IDN-018)
    tokens = _tokens(pg_query, email)
    assert len(tokens) == 1 and tokens[0]["refresh_hash"] == refresh_hash
    old = stack.client.get(
        f"{stack.base_url}/worker/notes/?commits={sha}",
        headers={"Authorization": f"Bearer {before['access_token']}"},
    )
    assert old.status_code == 401  # expired on the server's clock
    fresh = stack.client.get(
        f"{stack.base_url}/worker/notes/?commits={sha}",
        headers={"Authorization": f"Bearer {after['access_token']}"},
    )
    assert fresh.status_code == 200 and sha in fresh.json()["notes"]


def test_I1_revoked_key_401(stack):
    """IDN-025, IDN-026: an org key with notes:write works, and answers 401 once it is revoked."""
    made = stack.admin.post(
        "/v1/api-keys",
        json={
            "name": "i1 notes",
            "principal_type": "service",
            "scopes": ["notes:write"],
        },
    )
    assert made.status_code == 201, made.text
    key = made.json()["key"]
    call = lambda: stack.client.post(
        f"{stack.base_url}/worker/notes/upload",
        headers={"X-API-Key": key},
        json={"entries": []},
    )
    assert call().status_code == 200
    assert stack.admin.delete(f"/v1/api-keys/{made.json()['id']}").status_code == 204
    revoked = call()
    assert revoked.status_code == 401
    assert isinstance(revoked.json()["error"], str)


def test_I1_web_session(stack):
    """IDN-009, IDN-011, PRV-001: dev login, then SessionInfo with role manager, the team, per_person_views false."""
    carol = stack.session(
        _email("carol"), name="Carol", role="manager", teams=["payments"]
    )
    info = carol.get("/v1/session")
    assert info.status_code == 200
    body = info.json()
    assert body["pending"] is False
    assert body["org"]["role"] == "manager"
    assert [t["name"] for t in body["org"]["teams"]] == ["payments"]
    assert body["org"]["per_person_views"] is False
    assert body["org"]["slug"] == body["home_org_slug"]
    assert any(o["slug"] == body["org"]["slug"] and o["is_home"] for o in body["orgs"])


def test_I1_discover(stack, mailbox):
    """IDN-043: an unknown email gets only the email code method and no message is sent."""
    address = _email("nobody", "unknown.test")
    response = stack.post("/auth/discover", json={"email": address})
    assert response.status_code == 200
    assert response.json() == {"methods": ["email_code"]}
    messages = mailbox.client.get("/api/v1/messages", params={"limit": 200}).json()
    assert not [
        m
        for m in messages.get("messages", [])
        if any(t["Address"].lower() == address for t in m.get("To", []))
    ]


def test_I1_superuser_by_email(stack):
    """ORG-025: PLATFORM_SUPERUSER_EMAILS makes root@localtest.me a platform superuser."""
    root = stack.session("root@localtest.me", name="Root")
    info = root.get("/v1/session").json()
    assert "superuser" in info["platform_roles"]


def test_I1_org_isolation(stack, org, pg_query):
    """ORG-003: alice (default org only) is refused 403 org_forbidden for another org on session and /v1 reads."""
    other = org(f"initech-{uuid4().hex[:6]}", directory_source="manual")
    alice = stack.session(_email("alice-iso"))
    for path in ("/v1/session", "/v1/api-keys"):
        refused = alice.get(path, headers={"X-Gitai-Org": other["slug"]})
        assert refused.status_code == 403, (path, refused.text)
        assert refused.json()["error"]["code"] == "org_forbidden"
    own = alice.get("/v1/session").json()["org"]["slug"]
    assert alice.get("/v1/session", headers={"X-Gitai-Org": own}).status_code == 200


def test_I1_personal_key_analyze_auth(stack):
    """IDN-029 (partial, needs T35 for the Cube side): a personal analyze:read key is not refused on /api/cube/meta.

    `/api/cube/meta` is still a 501 stub, so only "not 401 or 403" can be asserted for the good key. Once the route is
    implemented the bad key must be exactly 401, and this test asserts it then.
    """
    alice = stack.session(_email("alice-key"))
    created = alice.post(
        "/v1/api-keys", json={"name": "i1 analyze", "principal_type": "personal"}
    )
    assert created.status_code == 201
    assert created.json()["scopes"] == ["analyze:read"]
    good = stack.client.get(
        f"{stack.base_url}/api/cube/meta", headers={"x-api-key": created.json()["key"]}
    )
    assert good.status_code not in (401, 403), good.text
    bad = stack.client.get(
        f"{stack.base_url}/api/cube/meta", headers={"x-api-key": "gai_" + "z" * 40}
    )
    if good.status_code == 501:
        assert bad.status_code == 501  # the stub does not look at the key
    else:
        assert bad.status_code == 401


def test_I1_notes_need_authentication(stack, dev_user):
    """NOT-016: no credentials is 401 and a wrong scope is 403 on both notes routes, with the CLI error shape."""
    for response in (
        stack.client.post(
            f"{stack.base_url}/worker/notes/upload", json={"entries": []}
        ),
        stack.client.get(
            f"{stack.base_url}/worker/notes/", params={"commits": "abcd1234"}
        ),
    ):
        assert response.status_code == 401
        assert isinstance(response.json()["error"], str)
    dev = dev_user(_email("alice-auth"))
    key = dev.session.post(
        "/v1/api-keys", json={"name": "i1 analyze only", "principal_type": "personal"}
    ).json()["key"]
    wrong = stack.client.get(
        f"{stack.base_url}/worker/notes/",
        params={"commits": "abcd1234"},
        headers={"X-API-Key": key},
    )
    assert wrong.status_code == 403
    assert isinstance(wrong.json()["error"], str)


def test_I1_https_only():
    """CMP-006: the stack answers HTTPS only; plain HTTP to the public name is refused."""
    with pytest.raises(httpx.ConnectError) as refused:
        httpx.get("http://gitai.localtest.me/healthz", timeout=10, trust_env=False)
    assert "refused" in str(refused.value).lower()


def test_I1_org_bootstrap(pg_query):
    """PLT-015: the migrate service seeded exactly one default org, with the id and slug of the environment."""
    default = pg_query("SELECT id::text AS id, slug FROM orgs WHERE is_default")
    assert len(default) == 1
    assert default[0]["id"] == os.environ["ORG_ID"]
    assert (
        pg_query(
            "SELECT count(*) AS n FROM job_schedules WHERE org_id = %s::uuid",
            (default[0]["id"],),
        )[0]["n"]
        > 0
    )


def test_I1_health_endpoints(stack):
    """NFR-021: /healthz and /readyz are 200 without authentication."""
    assert stack.get("/healthz").status_code == 200
    ready = stack.get("/readyz")
    assert ready.status_code == 200, ready.text


def test_I1_runs_without_azure(stack):
    """OPS-020: no Azure credentials in the runner, the test egress profile, the blob store is Azurite, real hosts unreachable."""
    assert os.environ.get("EGRESS_PROFILE") == "test"
    assert not [k for k in os.environ if k.startswith("AZURE_")]
    assert "devstoreaccount1" in os.environ["BLOB_CONNECTION_STRING"]
    # no route out: a straight connection fails, and through the egress proxy the CONNECT is refused with 403
    with pytest.raises(httpx.TransportError):
        httpx.get("https://api.github.com/", timeout=15, trust_env=False)
    proxy = os.environ.get("HTTPS_PROXY") or "http://egress-proxy:3128"
    with pytest.raises(httpx.ProxyError) as denied:
        httpx.get("https://api.github.com/", proxy=proxy, timeout=15, trust_env=False)
    assert "403" in str(denied.value)
    assert (
        stack.get("/readyz").status_code == 200
    )  # the api reaches Postgres, ClickHouse and Azurite


def test_I1_oidc_second_provider(
    stack, dev_user, bare_remote, org, pg_query, oidc_login
):
    """IDN-042, IDN-044, ORG-016: pat signs in through a second OIDC provider of a manual org, logs the CLI in, uploads a note."""
    provider = f"i1-idp-{uuid4().hex[:6]}"
    initech = org(f"initech-{uuid4().hex[:6]}", directory_source="manual")
    email = _email("pat", "initech.test")
    pat_id = str(uuid4())
    try:
        pg_query(
            "INSERT INTO oidc_providers (id, name, issuer_url, client_id) VALUES (%s, 'Initech SSO', %s, 'i1-client')",
            (provider, os.environ["MOCK_OIDC_ISSUER"]),
        )
        pg_query(
            "UPDATE orgs SET oidc_provider_id = %s WHERE id = %s",
            (provider, initech["id"]),
        )
        pg_query(
            "INSERT INTO people (id, display_name, primary_email) VALUES (%s, 'Pat', %s)",
            (pat_id, email),
        )
        pg_query(
            "INSERT INTO org_memberships (org_id, person_id, role, role_source, is_home, home_source) "
            "VALUES (%s, %s, 'member', 'manual', true, 'manual')",
            (initech["id"], pat_id),
        )
        session = oidc_login(email, provider=provider)
        info = session.get("/v1/session").json()
        assert info["email"] == email and info["pending"] is False
        assert info["home_org_slug"] == initech["slug"]
        assert info["org"]["slug"] == initech["slug"]
        identity = pg_query(
            "SELECT provider FROM person_identities WHERE person_id = %s", (pat_id,)
        )
        assert identity == [{"provider": provider}]

        dev = dev_user(email, login=False)
        _login_via_device_flow(dev, session)
        assert email in dev.whoami()
        remote = bare_remote(f"initech/i1-{uuid4().hex[:8]}")
        repo = dev.clone(remote)
        sha = dev.commit(repo, "initech work", {"a.txt": "one\n"})
        dev.push(repo)
        dev.wait_note_server(sha)
        stored = pg_query(
            "SELECT org_id::text AS org_id FROM notes WHERE commit_sha = %s", (sha,)
        )
        assert stored == [{"org_id": initech["id"]}]
    finally:
        pg_query(
            "UPDATE orgs SET oidc_provider_id = NULL WHERE id = %s", (initech["id"],)
        )
        pg_query("DELETE FROM oidc_login_states WHERE provider_id = %s", (provider,))
        pg_query("DELETE FROM person_identities WHERE provider = %s", (provider,))
        pg_query("DELETE FROM oidc_providers WHERE id = %s", (provider,))


# ---- notes ------------------------------------------------------------------------------------------------------------


def test_I1_cross_machine_attribution(dev_user, bare_remote, fake_agent, pg_query):
    """NOT-001, NOT-002, NOT-017, CMP-006: alice commits 20 AI and 5 human lines; bob (fresh HOME) sees them by blame and stats."""
    remote = bare_remote(f"acme/alpha-{uuid4().hex[:6]}")
    alice = dev_user(_email("alice-x"))
    repo_a = alice.clone(remote)
    alice.commit(repo_a, "base", {"README.md": "base\n"})
    agent = fake_agent(alice, repo_a)
    agent.write("src/ai.py", "".join(f"print({i})\n" for i in range(20)))
    alice.human_edit(repo_a, "src/human.py", "".join(f"h = {i}\n" for i in range(5)))
    sha = alice.commit(repo_a, "ai and human")
    alice.push(repo_a)
    note = alice.wait_note_server(sha)
    assert agent.session_key in note
    assert _note_count(pg_query, sha) == 1

    bob = dev_user(_email("bob-x"))
    repo_b = bob.clone(remote)
    assert bob.git("rev-parse", "HEAD", cwd=repo_b).stdout.strip() == sha
    bob.git_ai("fetch-notes", cwd=repo_b)
    blame = bob.git_ai("blame", "src/ai.py", cwd=repo_b).stdout
    ai_lines = [line for line in blame.splitlines() if "claude" in line.lower()]
    assert len(ai_lines) == 20, blame
    stats = json.loads(bob.git_ai("stats", "--json", "HEAD", cwd=repo_b).stdout)
    assert stats["ai_additions"] == 20, stats
    assert stats["human_additions"] == 5, stats
    assert _note_count(pg_query, sha) == 1
    # 05 section 5.1 item 8 (UNVERIFIED): the CLI uploads SHAs in lower case
    assert sha == sha.lower()
    assert pg_query("SELECT 1 FROM notes WHERE commit_sha = %s", (sha,))
    attestations, metadata = parse_note(note)
    assert metadata["schema_version"].startswith("authorship/3.")
    assert any(path == "src/ai.py" for path, _ in attestations)


def test_I1_human_only_commit_has_note(dev_user, bare_remote, pg_query):
    """NOT-012, CMP-013: ten human lines, no agent: the server still holds a note for the SHA, with no AI attestations (D38)."""
    remote = bare_remote(f"acme/i1-{uuid4().hex[:8]}")
    alice = dev_user(_email("alice-h"))
    repo = alice.clone(remote)
    sha = alice.commit(
        repo, "human only", {"h.txt": "".join(f"line {i}\n" for i in range(10))}
    )
    alice.push(repo)
    content = alice.wait_note_server(sha)
    attestations, _ = parse_note(content)
    for _, entries in attestations:
        assert all(not entry.startswith("s_") for entry, _ in entries), content
    assert pg_query("SELECT parse_status FROM notes WHERE commit_sha = %s", (sha,)) == [
        {"parse_status": "ok"}
    ]
    assert not pg_query(
        "SELECT 1 FROM note_ranges r JOIN note_sessions s USING (org_id, commit_sha) WHERE r.commit_sha = %s",
        (sha,),
    )


def test_I1_note_arrived_enqueued(dev_user, bare_remote, pg_query, wait_for):
    """NOT-013: after the upload a `note_arrived` job with dedupe key `note:<sha>` exists, once."""
    remote = bare_remote(f"acme/i1-{uuid4().hex[:8]}")
    alice = dev_user(_email("alice-j"))
    repo = alice.clone(remote)
    sha = alice.commit(repo, "work", {"a.txt": "one\n"})
    alice.push(repo)
    alice.wait_note_server(sha)
    rows = wait_for(
        lambda: pg_query(
            "SELECT kind, dedupe_key FROM jobs WHERE kind = 'note_arrived' AND dedupe_key = %s",
            (f"note:{sha}",),
        ),
        timeout=30,
        message="no note_arrived job",
    )
    assert rows == [{"kind": "note_arrived", "dedupe_key": f"note:{sha}"}]


def test_I1_raw_archive_written(dev_user, bare_remote, pg_query, wait_for):
    """NOT-010, NOT-014: a raw_batches row of kind notes and the blob under raw/{org_id}/notes/ in Azurite, holding the SHA."""
    remote = bare_remote(f"acme/i1-{uuid4().hex[:8]}")
    alice = dev_user(_email("alice-r"))
    repo = alice.clone(remote)
    sha = alice.commit(repo, "work", {"a.txt": "one\n"})
    alice.push(repo)
    alice.wait_note_server(sha)
    org_id = pg_query(
        "SELECT org_id::text AS org_id FROM notes WHERE commit_sha = %s", (sha,)
    )[0]["org_id"]

    def archived():
        for row in pg_query(
            "SELECT blob_key FROM raw_batches WHERE kind = 'notes' AND org_id = %s ORDER BY received_at DESC",
            (org_id,),
        ):
            response = _blob_get(row["blob_key"])
            if response.status_code == 200 and sha.encode() in _raw_bytes(response):
                return row["blob_key"]
        return None

    key = wait_for(archived, timeout=30, message="no raw batch holds the note")
    assert key.startswith(f"raw/{org_id}/notes/")


def test_I1_replay_idempotent(stack, dev_user, bare_remote, pg_query):
    """NOT-004, NOT-009: the last batch, byte for byte from the raw archive, is 200 and adds no note version."""
    remote = bare_remote(f"acme/i1-{uuid4().hex[:8]}")
    alice = dev_user(_email("alice-p"))
    repo = alice.clone(remote)
    sha = alice.commit(repo, "work", {"a.txt": "one\n"})
    alice.push(repo)
    alice.wait_note_server(sha)
    org_id = pg_query(
        "SELECT org_id::text AS org_id FROM notes WHERE commit_sha = %s", (sha,)
    )[0]["org_id"]
    batch = None
    for row in pg_query(
        "SELECT blob_key FROM raw_batches WHERE kind = 'notes' AND org_id = %s ORDER BY received_at DESC",
        (org_id,),
    ):
        response = _blob_get(row["blob_key"])
        if response.status_code == 200 and sha.encode() in _raw_bytes(response):
            batch = _raw_bytes(response)
            break
    assert batch is not None, "the raw archive holds no batch with the SHA"
    count = lambda: pg_query(
        "SELECT count(*) AS n FROM note_versions WHERE commit_sha = %s", (sha,)
    )[0]["n"]
    before = count()
    token = _credentials(alice)["access_token"]
    response = stack.client.post(
        f"{stack.base_url}/worker/notes/upload",
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
        content=batch,
    )
    assert response.status_code == 200, response.text
    assert response.json()["failure_count"] == 0
    assert count() == before == 1
    assert _note_count(pg_query, sha) == 1


# ---- logout ----------------------------------------------------------------------------------------------------------


class _Listener:
    """A TCP listener that counts connections: the CLI is pointed at it after login to prove `logout` is local."""

    def __init__(self):
        self.server = socket.socket()
        self.server.bind(("127.0.0.1", 0))
        self.server.listen(8)
        self.server.settimeout(0.2)
        self.connections = 0
        self.stopped = False
        self.thread = threading.Thread(target=self._run, daemon=True)
        self.thread.start()

    @property
    def port(self):
        return self.server.getsockname()[1]

    def _run(self):
        while not self.stopped:
            try:
                conn, _ = self.server.accept()
            except (TimeoutError, OSError):
                continue
            self.connections += 1
            conn.close()

    def stop(self):
        self.stopped = True
        self.thread.join(timeout=2)
        self.server.close()


def test_I1_logout_is_local(stack, dev_user, pg_query, wait_for):
    """IDN-038: `git-ai logout` makes no api request (a positive control shows the listener would see one), leaves the server's token row alone, and whoami then says not logged in.

    The runner cannot read `docker compose logs api`, so the api request count is replaced by a stronger local check: after
    the login the CLI's `api_base_url` points at a listener that counts connections, and `logout` must not open one. The
    token rows are compared before and after.
    """
    email = _email("alice-lo")
    dev = dev_user(email, login=False)
    _login_via_device_flow(dev, stack.session(email))
    assert email in dev.whoami()
    before = _tokens(pg_query, email)
    assert len(before) == 1

    config = dev.home / ".git-ai" / "config.json"
    settings = json.loads(config.read_text())
    listener = _Listener()
    try:
        config.write_text(
            json.dumps(
                dict(settings, api_base_url=f"https://127.0.0.1:{listener.port}")
            )
        )
        dev.git_ai("logout")
        # bounded poll: the listener must stay untouched for 2 s after the CLI exited
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline:
            assert listener.connections == 0
            time.sleep(0.1)
        # positive control: a command that does call the api (`git-ai login` asks for a device code at once) is seen
        process = subprocess.Popen(
            ["git-ai", "login"],
            cwd=dev.home,
            env=dev.env,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
        try:
            wait_for(
                lambda: listener.connections > 0,
                timeout=30,
                message="the listener saw no connection from `git-ai login`",
            )
        finally:
            process.kill()
            process.wait()
    finally:
        listener.stop()
        config.write_text(json.dumps(settings))
    assert _tokens(pg_query, email) == before
    assert not _credentials_path(dev).exists()
    whoami = dev.git_ai("whoami", check=False)
    assert email not in whoami.stdout + whoami.stderr
    assert "not logged in" in (whoami.stdout + whoami.stderr).lower()


# ---- the installer path ------------------------------------------------------------------------------------------------


def test_I1_install_nonce_login(stack, dev_user, pg_query):
    """IDN-013, IDN-014: `git-ai exchange-nonce` with a nonce from `/v1/install-nonce` logs the CLI in without a browser."""
    email = _email("alice-nonce")
    dev = dev_user(email)  # the fixture logs in through exactly this path
    assert email in dev.whoami()
    assert len(_tokens(pg_query, email)) == 1


def test_I1_route_audit(stack):
    """The route audit of 09 section 4.2 and F1: no 501, 5xx or missing answer on routes of T08, T10, T11, T12 and T14."""
    spec = importlib.util.spec_from_file_location(
        "i1_route_audit", Path(__file__).parent / "tools" / "route_audit.py"
    )
    route_audit = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(route_audit)

    rows = route_audit.audit(stack.base_url, "/certs/rootCA.pem")
    report, failures = route_audit.summarize(rows)
    print(report)
    assert not failures, report
    owners = {r["owner"] for r in rows}
    assert all(re.fullmatch(r"T\d+", owner) for owner in owners), owners
    assert (
        route_audit.MUST_BE_IMPLEMENTED <= owners
    )  # the audited table still covers every must-implement owner


def test_I1_clock_is_real_again(clock):
    """Hygiene: no scenario leaves the server clock moved (the clock fixture resets it after each test)."""
    assert abs((clock.now() - datetime.now(UTC)).total_seconds()) < 120

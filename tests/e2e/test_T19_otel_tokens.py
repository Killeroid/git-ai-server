"""T19 end-to-end tests: per-user OTel tokens, discovery and JWKS, the OTLP ingest proxy and the helper binary.

Requirement IDs: ORG-014, ORG-021, OTL-002, OTL-003, OTL-004, OTL-005, OTL-006, OTL-019, OTL-020, OTL-021.

The runner has no Node, so tokens for the tests are signed here with the stack's own key (`OTEL_JWT_PRIVATE_KEY_PATH`,
`/certs/otel-jwt.pem`, read-only in the runner) through the `openssl` command; the api's `mint-otel-token` command is covered
by `server/packages/api/test/t19_otlp_proxy.int.test.ts`. Tests that need the proxy or two orgs are skipped when
`OTEL_AUTHENTICATOR` is not `proxy`; tests 12 to 14 run in `proxy` and `oidc` mode (09 section 10 G36 item 15). Rows are found
by a unique `session.id` per test, so nothing assumes an empty database.
"""

import base64
import hashlib
import json
import os
import re
import stat
import subprocess
import time
import uuid
from pathlib import Path

import httpx
import pytest

FIXTURES = (
    Path("/fixtures/otel")
    if Path("/fixtures/otel").is_dir()
    else Path(__file__).resolve().parents[1] / "fixtures" / "otel"
)
MODE = os.environ.get("OTEL_AUTHENTICATOR", "proxy")
KEY_PATH = os.environ.get("OTEL_JWT_PRIVATE_KEY_PATH", "/certs/otel-jwt.pem")
ISSUER = os.environ.get("PUBLIC_BASE_URL", "https://gitai.localtest.me").rstrip("/")
DEFAULT_ORG = os.environ.get("ORG_ID", "01920000-0000-7000-8000-000000000001")
COLLECTOR = os.environ.get("E2E_OTEL_COLLECTOR_URL", "http://otel-collector:4318")
HELPER_BIN = Path(
    os.environ.get(
        "E2E_OTEL_HELPER_BIN",
        "/work/tools/otel-helper/target-linux/release/gitai-otel-helper",
    )
)
SESSION_ID = "0b9f4c2e-6d1a-4f3b-9c55-2a7e1d8b3f10"
DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code"
PUBLISH = Path(__file__).resolve().parents[2] / "tools/otel-helper/scripts/publish.sh"

proxy_only = pytest.mark.skipif(
    MODE != "proxy", reason="the api proxy is off outside proxy mode (OTL-021)"
)


# ---- helpers -------------------------------------------------------------------------------------------------------


def b64(data):
    return base64.urlsafe_b64encode(data).rstrip(b"=").decode()


def key_id():
    """The `kid` the api derives: first 16 bytes of the SHA-256 of the SPKI DER public key, base64url."""
    der = subprocess.run(
        ["openssl", "pkey", "-in", KEY_PATH, "-pubout", "-outform", "DER"],
        capture_output=True,
        check=True,
    ).stdout
    return b64(hashlib.sha256(der).digest()[:16])


def mint(sub, email, org_id=None, ttl=3600, pending=False):
    """An OTel JWT signed with the stack's key, with the claims of `otel-jwt.ts` (ttl may be negative: already expired)."""
    iat = int(time.time())
    claims = {
        "iss": ISSUER,
        "aud": "gitai-otel",
        "sub": sub,
        "email": email,
        "iat": iat,
        "nbf": iat - 30,
        "exp": iat + ttl,
        "jti": str(uuid.uuid4()),
    }
    if org_id:
        claims["org_id"] = org_id
    if pending:
        claims["pending"] = True
    header = {"alg": "RS256", "typ": "JWT", "kid": key_id()}
    signing_input = (
        b64(json.dumps(header, separators=(",", ":")).encode())
        + "."
        + b64(json.dumps(claims, separators=(",", ":")).encode())
    )
    signature = subprocess.run(
        ["openssl", "dgst", "-sha256", "-sign", KEY_PATH],
        input=signing_input.encode(),
        capture_output=True,
        check=True,
    ).stdout
    return f"{signing_input}.{b64(signature)}"


def shared_token(days=1):
    return mint("shared", "shared", ttl=days * 86400)


def access_token(stack, session, client_id="git-ai-cli"):
    """A git-ai OAuth access token for the person behind `session`: the real device flow, approved from the web session."""
    started = stack.post("/worker/oauth/device/code", json={})
    assert started.status_code == 200, started.text
    device = started.json()
    approved = session.post(f"/v1/device/{device['user_code']}/approve")
    assert approved.status_code == 204, approved.text
    for _ in range(30):
        response = stack.post(
            "/worker/oauth/token",
            json={
                "grant_type": DEVICE_GRANT,
                "device_code": device["device_code"],
                "client_id": client_id,
            },
        )
        if response.status_code == 200:
            return response.json()["access_token"]
        assert response.json().get("error") in ("authorization_pending", "slow_down")
        time.sleep(device.get("interval", 1))
    raise AssertionError("the device code was never exchanged")


def otel_token(stack, bearer):
    return stack.post("/v1/otel/token", headers={"Authorization": f"Bearer {bearer}"})


def decode(token):
    part = token.split(".")[1]
    return json.loads(base64.urlsafe_b64decode(part + "=" * (-len(part) % 4)))


def fixture_requests(session_id, replace=None):
    """The requests of claude-code-session.jsonl as (signal, body), with a unique session id and `replace` applied."""
    text = (FIXTURES / "claude-code-session.jsonl").read_text()
    text = text.replace(SESSION_ID, session_id)
    for old, new in (replace or {}).items():
        text = text.replace(old, new)
    return [
        ("metrics" if "resourceMetrics" in line else "logs", json.loads(line))
        for line in text.splitlines()
        if line.strip()
    ]


def shifted_to_now(requests):
    """The fixture's December 2026 times moved to now (the 90-day TTL would remove old rows)."""
    times = []

    def collect(node):
        if isinstance(node, dict):
            for key, value in node.items():
                if key == "timeUnixNano":
                    times.append(int(value))
                else:
                    collect(value)
        elif isinstance(node, list):
            for value in node:
                collect(value)

    collect([body for _, body in requests])
    offset = time.time_ns() - max(times) - 60 * 10**9

    def move(node):
        if isinstance(node, dict):
            return {
                key: str(int(value) + offset)
                if key.endswith("UnixNano") and isinstance(value, str)
                else move(value)
                for key, value in node.items()
            }
        if isinstance(node, list):
            return [move(value) for value in node]
        return node

    return [(signal, move(body)) for signal, body in requests]


def post_otlp(stack, requests, token, extra_headers=None, expect=None):
    """POST each request to `{base}/v1/otlp/v1/<signal>` with `Authorization: Bearer <token>`; returns the responses."""
    responses = []
    for signal, body in shifted_to_now(requests):
        headers = {"Content-Type": "application/json", **(extra_headers or {})}
        if token is not None:
            headers["Authorization"] = f"Bearer {token}"
        response = stack.client.post(
            f"{stack.base_url}/v1/otlp/v1/{signal}", json=body, headers=headers
        )
        if expect is not None:
            assert response.status_code == expect, (
                signal,
                response.status_code,
                response.text[:300],
            )
        responses.append(response)
    return responses


EMAILS_SQL = (
    "SELECT DISTINCT email FROM gitai.fact_edit_decisions WHERE session_id = {s:String}"
)
ORGS_SQL = "SELECT DISTINCT toString(org_id) AS o FROM gitai.fact_edit_decisions WHERE session_id = {s:String}"


def emails_for(ch_query, session_id):
    return sorted(r["email"] for r in ch_query(EMAILS_SQL, {"s": session_id}))


def count_rows(ch_query, session_id):
    return ch_query(
        "SELECT count() AS n FROM gitai.otel_metrics_sum WHERE Attributes['session.id'] = {s:String}",
        {"s": session_id},
    )[0]["n"]


def email(label):
    return f"{label}-{uuid.uuid4().hex[:8]}@example.com"


# ---- tokens, discovery, JWKS (9, 10, 11, 15) -------------------------------------------------------------------------


def test_T19_token_for_logged_in_user(stack):  # OTL-003, OTL-004, OTL-005
    address = email("alice")
    session = stack.session(address)
    access = access_token(stack, session)
    response = otel_token(stack, access)
    assert response.status_code == 200, response.text
    body = response.json()
    claims = decode(body["token"])
    assert claims["email"] == address
    assert claims["sub"] == session.person_id
    assert claims["iss"] == ISSUER and claims["aud"] == "gitai-otel"
    assert claims["exp"] - claims["iat"] == 3600
    assert claims["nbf"] == claims["iat"] - 30
    # the signature verifies with the keys of /.well-known/jwks.json (openssl, from the JWK's modulus and exponent)
    keys = stack.get("/.well-known/jwks.json").json()["keys"]
    header = json.loads(
        base64.urlsafe_b64decode(
            body["token"].split(".")[0] + "=" * (-len(body["token"].split(".")[0]) % 4)
        )
    )
    assert header["alg"] == "RS256" and header["typ"] == "JWT"
    jwk = next(k for k in keys if k["kid"] == header["kid"])
    assert jwk["kty"] == "RSA" and jwk["e"] == "AQAB" and jwk["use"] == "sig"
    assert jwk["kid"] == key_id()  # the stack's own key, as `kid_is_stable` computes it


def test_T19_helper_client_id_gets_a_token(stack):  # OTL-004 (client gitai-otel-helper)
    session = stack.session(email("helper-client"))
    access = access_token(stack, session, client_id="gitai-otel-helper")
    assert otel_token(stack, access).status_code == 200


def test_T19_api_key_rejected(stack):  # OTL-004
    session = stack.session(email("keys"))
    created = session.post(
        "/v1/api-keys", json={"name": "laptop", "principal_type": "personal"}
    )
    assert created.status_code == 201
    response = stack.post(
        "/v1/otel/token", headers={"X-API-Key": created.json()["key"]}
    )
    assert response.status_code == 403
    assert response.json()["error"]["code"] == "forbidden"
    none = stack.post("/v1/otel/token")
    assert none.status_code == 401
    assert none.json()["error"]["code"] == "unauthenticated"


def test_T19_discovery_document(stack):  # OTL-005
    response = stack.get("/.well-known/openid-configuration")
    assert response.status_code == 200
    doc = response.json()
    assert doc["issuer"] == ISSUER
    assert doc["jwks_uri"] == f"{ISSUER}/.well-known/jwks.json"
    assert doc["token_endpoint"] == f"{ISSUER}/v1/otel/token"
    assert doc["id_token_signing_alg_values_supported"] == ["RS256"]
    jwks = stack.get(
        "/.well-known/jwks.json"
    )  # the same origin the tests reach the stack on
    assert jwks.status_code == 200
    assert jwks.headers["cache-control"] == "public, max-age=300"
    assert key_id() in [k["kid"] for k in jwks.json()["keys"]]


def test_T19_token_lifetime_and_kid(stack):  # OTL-004
    session = stack.session(email("lifetime"))
    token = otel_token(stack, access_token(stack, session)).json()["token"]
    claims = decode(token)
    assert claims["exp"] - claims["iat"] == 3600
    kid = json.loads(base64.urlsafe_b64decode(token.split(".")[0] + "=="))["kid"]
    assert kid in [k["kid"] for k in stack.get("/.well-known/jwks.json").json()["keys"]]


# ---- the OTLP path in every mode (12, 13, 14) -------------------------------------------------------------------------


@pytest.mark.skipif(
    not (HELPER_BIN.is_file() and os.access(HELPER_BIN, os.X_OK)),
    reason="needs the Linux helper binary: run `task otel-helper:linux` first (E2E_OTEL_HELPER_BIN)",
)
def test_T19_helper_end_to_end(stack, ch_query, wait_for, tmp_path):  # OTL-006
    address = email("helper")
    session = stack.session(address)
    home = tmp_path / "home"
    home.mkdir()
    env = {
        "HOME": str(home),
        "PATH": os.environ["PATH"],
        "SSL_CERT_FILE": "/etc/ssl/certs/ca-certificates.crt",
    }
    # nothing signed in yet: exactly {} and exit 0
    empty = subprocess.run(
        [str(HELPER_BIN), "headers", "--base-url", stack.base_url],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert empty.returncode == 0 and empty.stdout == "{}\n"

    login = subprocess.Popen(
        [str(HELPER_BIN), "login", "--base-url", stack.base_url],
        env=env,
        stderr=subprocess.PIPE,
        stdout=subprocess.PIPE,
        text=True,
    )
    code = None
    seen = []
    try:
        for line in login.stderr:
            seen.append(line)
            match = re.match(r"GITAI_USER_CODE=(\S+)", line)
            if match:
                code = match.group(1)
                break
        assert code, "the helper printed no GITAI_USER_CODE:\n" + "".join(seen)
        approved = session.post(f"/v1/device/{code}/approve")
        assert approved.status_code == 204, approved.text
        rest = login.stderr.read()
        login.wait(timeout=120)
    finally:
        if login.poll() is None:
            login.kill()
    assert login.returncode == 0, "".join(seen) + rest
    assert f"Signed in as {address}" in rest

    result = subprocess.run(
        [str(HELPER_BIN), "headers", "--base-url", stack.base_url],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert result.returncode == 0
    header = json.loads(result.stdout)
    assert list(header) == ["Authorization"] and header["Authorization"].startswith(
        "Bearer "
    )
    token = header["Authorization"].removeprefix("Bearer ")
    assert decode(token)["email"] == address
    status = subprocess.run(
        [str(HELPER_BIN), "status", "--base-url", stack.base_url],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert status.returncode == 0 and address in status.stdout
    # a second call is served from the cache with the same token
    again = subprocess.run(
        [str(HELPER_BIN), "headers", "--base-url", stack.base_url],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert again.stdout == result.stdout

    sid = str(uuid.uuid4())
    post_otlp(stack, fixture_requests(sid), token, expect=200)
    wait_for(
        lambda: emails_for(ch_query, sid),
        timeout=60,
        message="rows did not arrive",
    )
    assert emails_for(ch_query, sid) == [
        address
    ]  # identity from the token (proxy and oidc mode)

    subprocess.run(
        [str(HELPER_BIN), "logout", "--base-url", stack.base_url],
        env=env,
        check=True,
        timeout=30,
    )
    after = subprocess.run(
        [str(HELPER_BIN), "headers", "--base-url", stack.base_url],
        env=env,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )
    assert after.stdout == "{}\n"


def test_T19_shared_token_accepted(
    stack, ch_query, wait_for
):  # OTL-002, OTL-020, OTL-021
    sid = str(uuid.uuid4())
    post_otlp(stack, fixture_requests(sid), shared_token(), expect=200)
    wait_for(
        lambda: count_rows(ch_query, sid), timeout=60, message="rows did not arrive"
    )
    # no subject: the client's own value stays
    assert emails_for(ch_query, sid) == ["dev1@example.com"]
    orgs = [r["o"] for r in ch_query(ORGS_SQL, {"s": sid})]
    assert orgs == [DEFAULT_ORG]


def test_T19_expired_token_rejected(stack, ch_query):  # OTL-002
    sid = str(uuid.uuid4())
    token = mint(str(uuid.uuid4()), "alice@example.com", DEFAULT_ORG, ttl=-120)
    responses = post_otlp(stack, fixture_requests(sid), token)
    assert [r.status_code for r in responses] == [401, 401]
    time.sleep(3)
    assert count_rows(ch_query, sid) == 0


# ---- the proxy (16 to 19c) ---------------------------------------------------------------------------------------------


@proxy_only
def test_T19_proxy_overwrites_identity(stack, ch_query, wait_for):  # OTL-020, OTL-003
    address = email("alice")
    session = stack.session(address)
    token = otel_token(stack, access_token(stack, session)).json()["token"]
    sid = str(uuid.uuid4())
    post_otlp(
        stack,
        fixture_requests(sid, {"dev1@example.com": "bob@example.com"}),
        token,
        expect=200,
    )
    wait_for(
        lambda: emails_for(ch_query, sid), timeout=60, message="rows did not arrive"
    )
    assert emails_for(ch_query, sid) == [address]  # alice, never bob
    assert (
        ch_query(
            "SELECT count() AS n FROM gitai.otel_metrics_sum WHERE Attributes['session.id'] = {s:String} AND Attributes['user.email'] = 'bob@example.com'",
            {"s": sid},
        )[0]["n"]
        == 0
    )


@proxy_only
def test_T19_proxy_strips_client_identity_header(stack, ch_query, wait_for):  # OTL-020
    address = email("alice")
    session = stack.session(address)
    token = otel_token(stack, access_token(stack, session)).json()["token"]
    sid = str(uuid.uuid4())
    post_otlp(
        stack,
        fixture_requests(sid),
        token,
        extra_headers={
            "X-Gitai-Subject": "bob@example.com",
            "X-Gitai-Org-Id": str(uuid.uuid4()),
        },
        expect=200,
    )
    wait_for(
        lambda: emails_for(ch_query, sid), timeout=60, message="rows did not arrive"
    )
    assert emails_for(ch_query, sid) == [address]
    assert [r["o"] for r in ch_query(ORGS_SQL, {"s": sid})] == [DEFAULT_ORG]


@proxy_only
def test_T19_proxy_rejects_bad_tokens(stack, ch_query):  # OTL-020, OTL-002
    address = email("alice")
    session = stack.session(address)
    access = access_token(stack, session)
    sid = str(uuid.uuid4())
    expired = mint(session.person_id, address, DEFAULT_ORG, ttl=-120)
    for label, token in (
        ("no token", None),
        ("garbage", "not-a-token"),
        ("expired", expired),
        ("git-ai access token", access),
    ):
        responses = post_otlp(stack, fixture_requests(sid), token)
        assert [r.status_code for r in responses] == [401, 401], label
        assert responses[0].json()["error"]["code"] == "unauthenticated", label
    time.sleep(3)
    assert count_rows(ch_query, sid) == 0


@proxy_only
def test_T19_collector_requires_proxy_token(stack):  # OTL-020, OTL-002
    address = email("alice")
    token = otel_token(stack, access_token(stack, stack.session(address))).json()[
        "token"
    ]
    _, body = fixture_requests(str(uuid.uuid4()))[0]
    with httpx.Client(trust_env=False, timeout=15) as client:
        for headers in (
            {"Authorization": f"Bearer {token}"},
            {
                "Authorization": f"Bearer {token}",
                "X-Gitai-Subject": address,
                "X-Gitai-Org-Id": DEFAULT_ORG,
            },
            {},
        ):
            response = client.post(
                f"{COLLECTOR}/v1/metrics", json=body, headers=headers
            )
            assert response.status_code == 401, headers


@proxy_only
def test_T19_proxy_stamps_home_org(stack, org, ch_query, wait_for):  # ORG-014
    slug = f"globex-{uuid.uuid4().hex[:6]}"
    globex = org(slug)
    address = email("erin")
    session = stack.session(address, orgs=[{"slug": slug, "role": "member"}], home=slug)
    token = otel_token(stack, access_token(stack, session)).json()["token"]
    assert decode(token)["org_id"] == globex["id"]
    sid = str(uuid.uuid4())
    post_otlp(
        stack,
        fixture_requests(sid),
        token,
        extra_headers={"X-Gitai-Org-Id": DEFAULT_ORG},
        expect=200,
    )
    wait_for(
        lambda: emails_for(ch_query, sid), timeout=60, message="rows did not arrive"
    )
    assert [r["o"] for r in ch_query(ORGS_SQL, {"s": sid})] == [globex["id"]]
    assert emails_for(ch_query, sid) == [address]


@proxy_only
def test_T19_shared_token_refused_with_two_orgs(
    stack, org, ch_query
):  # OTL-020, ORG-014
    org(f"globex-{uuid.uuid4().hex[:6]}")
    sid = str(uuid.uuid4())
    responses = post_otlp(stack, fixture_requests(sid), shared_token())
    assert [r.status_code for r in responses] == [401, 401]
    assert responses[0].json()["error"]["code"] == "shared_token_single_org"
    time.sleep(3)
    assert count_rows(ch_query, sid) == 0


@proxy_only
def test_T19_pending_otlp_held(stack, org, pg_query, ch_query, wait_for):  # ORG-021
    """A pending person's token: an OTLP post is 2xx, the batch is held under raw/pending/{person}, no `otel_*` rows."""
    rec = org(f"t19-pend-{uuid.uuid4().hex[:6]}", directory_source="manual")
    pending = stack.session(
        f"pend-{uuid.uuid4().hex[:8]}@acme.test", orgs=[], pending_org=rec["slug"]
    )
    token = otel_token(stack, access_token(stack, pending)).json()["token"]
    sid = str(uuid.uuid4())
    responses = post_otlp(stack, fixture_requests(sid), token)
    assert all(200 <= r.status_code < 300 for r in responses), [
        (r.status_code, r.text[:200]) for r in responses
    ]
    person = pending.person_id
    held = pg_query(
        "SELECT kind, blob_key FROM raw_batches WHERE held_for_person_id = %s ORDER BY kind",
        [person],
    )
    assert {row["kind"] for row in held} >= {"otlp_metrics", "otlp_logs"}
    assert all(row["blob_key"].startswith(f"raw/pending/{person}/") for row in held)
    # a barrier instead of a sleep: a member's post after it reaches the tables, so the pending batch had its turn
    member = stack.session(f"member-{uuid.uuid4().hex[:8]}@acme.test")
    control = str(uuid.uuid4())
    control_token = otel_token(stack, access_token(stack, member)).json()["token"]
    post_otlp(stack, fixture_requests(control), control_token, expect=200)
    wait_for(
        lambda: count_rows(ch_query, control) > 0,
        timeout=60,
        message="control batch not ingested",
    )
    assert count_rows(ch_query, sid) == 0


# ---- distribution (OTL-019) --------------------------------------------------------------------------------------------


def test_T19_publish_script_writes_sums_and_uploads(tmp_path):  # OTL-019
    dist = tmp_path / "dist"
    dist.mkdir()
    (dist / "gitai-otel-helper-x86_64-unknown-linux-gnu").write_bytes(b"linux binary")
    (dist / "gitai-otel-helper-aarch64-apple-darwin").write_bytes(b"mac binary")
    (dist / "notes.txt").write_text("not uploaded")
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    log = tmp_path / "az.log"
    az = bin_dir / "az"
    az.write_text(
        "#!/bin/sh\n"
        f'echo "$@" >>"{log}"\n'
        'if [ "$3" = "list" ]; then echo "${FAKE_AZ_EXISTING:-0}"; exit 0; fi\n'
        "while [ $# -gt 0 ]; do\n"
        f'  if [ "$1" = "--source" ]; then ls "$2" | sed "s/^/file /" >>"{log}"; fi\n'
        "  shift\n"
        "done\n"
    )
    az.chmod(az.stat().st_mode | stat.S_IEXEC)
    env = {
        "PATH": f"{bin_dir}:{os.environ['PATH']}",
        "AZURE_STORAGE_ACCOUNT": "stgitai",
    }
    done = subprocess.run(
        ["bash", str(PUBLISH), "v0.1.0", str(dist)],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )
    assert done.returncode == 0, done.stderr
    sums = (dist / "SHA256SUMS").read_text().splitlines()
    assert sorted(line.split("  ")[1] for line in sums) == [
        "gitai-otel-helper-aarch64-apple-darwin",
        "gitai-otel-helper-x86_64-unknown-linux-gnu",
    ]
    for line in sums:
        digest, name = line.split("  ")
        assert digest == hashlib.sha256((dist / name).read_bytes()).hexdigest()
    called = log.read_text()
    assert "storage blob upload-batch" in called
    assert "--destination downloads" in called
    assert "--destination-path gitai-otel-helper/v0.1.0" in called
    assert "--auth-mode login" in called
    assert "--overwrite false" in called
    # a version that already has blobs is never overwritten: nothing is uploaded
    before = log.read_text().count("upload-batch")
    exists = subprocess.run(
        ["bash", str(PUBLISH), "v0.1.0", str(dist)],
        env={**env, "FAKE_AZ_EXISTING": "3"},
        capture_output=True,
        text=True,
        check=False,
    )
    assert exists.returncode != 0 and "already" in exists.stderr
    assert log.read_text().count("upload-batch") == before
    assert "file SHA256SUMS" in called and "file notes.txt" not in called
    assert (
        subprocess.run(
            ["bash", str(PUBLISH), "../x", str(dist)],
            env=env,
            capture_output=True,
            check=False,
        ).returncode
        != 0
    )

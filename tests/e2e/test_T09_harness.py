"""T09: tests of the e2e harness itself (docs/tasks/T09-e2e-harness.md "Tests to write").

Requirement IDs: OPS-020 (mocks, guard), CMP-001 (pinned CLI through the harness), CMP-006 (mkcert CA trusted),
CMP-011 (E2E_CLIENT_GITAI_BIN, contract marker), CMP-013 (every commit gets a note, AI note from a Claude-style
session), NFR-023 (the unmodified pinned CLI), OPS-003 (the suite CI gates on), PLT-010 (test clock), ORG-001.
"""

import hashlib
import hmac
import json
import smtplib
import ssl
import subprocess
import sys
import threading
import urllib.request
import uuid
from datetime import UTC, datetime, timedelta
from email.message import EmailMessage
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path
from typing import ClassVar

import httpx
import pytest
from lib.github import deep_merge, post_webhook, sign
from lib.mocks import MOCK_ENTRA_URL, MOCK_GITHUB_URL, jwt_claims, verify_rs256
from lib.notes import parse_note

ROOT = Path(__file__).resolve().parents[2]
REPLAY = ROOT / "tools" / "otlp-replay" / "replay.py"


def unique_email(prefix="dev"):
    return f"{prefix}-{uuid.uuid4().hex[:8]}@acme.test"


def direct_client():
    """A client that ignores HTTP(S)_PROXY: the mocks are internal hosts."""
    return httpx.Client(trust_env=False, timeout=10)


# ---- stack, TLS (CMP-006) ------------------------------------------------------------------------------


def test_T09_stack_healthz(stack):  # CMP-006, OPS-003 (this suite is what CI gates on)
    response = stack.get("/healthz")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}
    assert stack.base_url.startswith("https://")
    # The system trust store, with no CA file named, accepts the mkcert CA: the entrypoint installed it (CMP-006).
    opener = urllib.request.build_opener(
        urllib.request.ProxyHandler({}),
        urllib.request.HTTPSHandler(context=ssl.create_default_context()),
    )
    with opener.open(f"{stack.base_url}/healthz", timeout=10) as system_trust:
        assert system_trust.status == 200


def test_T09_git_ai_version():  # CMP-001, NFR-023
    out = subprocess.run(
        ["git-ai", "--version"], capture_output=True, text=True, check=True
    ).stdout
    assert out.strip().startswith("1.7.7")


# ---- mock GitHub (OPS-020) -----------------------------------------------------------------------------


def test_T09_mock_github_routes(mock_github):  # OPS-020
    mock_github.add_route(
        "GET", "/repos/{owner}/{repo}", {"full_name": "{owner}/{repo}"}
    )
    with direct_client() as client:
        response = client.get(f"{MOCK_GITHUB_URL}/repos/acme/alpha")
    assert response.status_code == 200
    assert response.json() == {"full_name": "acme/alpha"}
    assert len(mock_github.requests()) == 1


def test_T09_mock_github_file_route(mock_github):  # OPS-020
    with direct_client() as client:
        response = client.post(f"{MOCK_GITHUB_URL}/app/installations/42/access_tokens")
    assert response.status_code == 201
    assert response.json()["token"] == "ghs_mock_42"


def test_T09_mock_github_filters_and_reset(mock_github):  # OPS-020
    mock_github.add_route(
        "GET", "/repos/{o}/{r}/milestones", [{"n": 1}], query={"state": "all"}
    )
    mock_github.add_route(
        "POST", "/graphql", {"data": {"q": 1}}, body_contains="query RepoPRs"
    )
    with direct_client() as client:
        assert (
            client.get(f"{MOCK_GITHUB_URL}/repos/acme/alpha/milestones").status_code
            == 404
        )
        assert client.get(
            f"{MOCK_GITHUB_URL}/repos/acme/alpha/milestones?state=all"
        ).json() == [{"n": 1}]
        assert (
            client.post(
                f"{MOCK_GITHUB_URL}/graphql", content='{"query": "query Other"}'
            ).status_code
            == 404
        )
        hit = client.post(
            f"{MOCK_GITHUB_URL}/graphql", content='{"query": "query RepoPRs"}'
        )
        assert hit.json() == {"data": {"q": 1}}
    assert len(mock_github.requests()) == 4
    mock_github.clear()
    assert mock_github.requests() == []


def test_T09_mock_github_times_and_rate_limit_headers(mock_github):  # OPS-020
    # "403 rate limited, then 200": the 403 route is consumed after one match, then the older 200 route answers.
    mock_github.add_route("GET", "/repos/{o}/{r}", {"ok": True})
    mock_github.add_route(
        "GET",
        "/repos/{o}/{r}",
        {"message": "rate limited"},
        status=403,
        headers={"Retry-After": "1", "X-RateLimit-Remaining": "0"},
        times=1,
    )
    with direct_client() as client:
        limited = client.get(f"{MOCK_GITHUB_URL}/repos/acme/alpha")
        assert limited.status_code == 403
        assert (
            limited.headers["x-ratelimit-remaining"] == "0"
        )  # the route's header wins
        assert limited.headers["retry-after"] == "1"
        ok = client.get(f"{MOCK_GITHUB_URL}/repos/acme/alpha")
        assert ok.status_code == 200
        assert (
            ok.headers["x-ratelimit-remaining"] == "4999"
        )  # default rate-limit headers
        assert int(ok.headers["x-ratelimit-reset"]) > 0
        assert ok.headers["x-github-request-id"]
        assert (
            client.get(f"{MOCK_GITHUB_URL}/repos/acme/alpha").status_code == 200
        )  # no `times`: forever


# ---- signed webhooks -----------------------------------------------------------------------------------


def test_T09_webhook_signature(stack):  # OPS-020
    body = b"{}"
    expected = "sha256=" + hmac.new(b"s", body, hashlib.sha256).hexdigest()
    assert sign(body, "s") == expected
    assert deep_merge({"a": {"b": 1, "c": 2}, "d": 3}, {"a": {"b": 9}}) == {
        "a": {"b": 9, "c": 2},
        "d": 3,
    }
    response = post_webhook(stack, "ping", {"zen": "test"})
    assert response.status_code in (202, 501), (
        response.text
    )  # 501 until T22 replaces the stub; never 401


def test_T09_github_webhook_fixture(github_webhook):  # OPS-020
    assert github_webhook("pull_request", "opened.json").status_code == 202


# ---- test clock (PLT-010) ------------------------------------------------------------------------------


def test_T09_clock(clock, pg_query):  # PLT-010
    target = datetime(2026, 1, 1, tzinfo=UTC)
    clock.set(target)
    assert clock.now() == target
    rows = pg_query(
        "select value from deployment_settings where key = 'test.clock_now'"
    )
    assert datetime.fromisoformat(rows[0]["value"]) == target
    clock.advance(timedelta(hours=1))
    assert clock.now() == target + timedelta(hours=1)
    clock.reset()
    assert abs((clock.now() - datetime.now(UTC)).total_seconds()) < 5


# ---- git remotes and the pinned CLI (CMP-001, CMP-013) --------------------------------------------------


@pytest.mark.contract
def test_T09_remote_looks_like_github(dev_user, bare_remote):  # CMP-001
    remote = bare_remote("acme/alpha")
    dev = dev_user(unique_email(), login=False, notes_backend="git_notes")
    repo = dev.clone(remote)
    sha = dev.commit(repo, "first", {"README.md": "hello\n"})
    dev.push(repo)
    origin = dev.git("config", "remote.origin.url", cwd=repo).stdout.strip()
    assert origin == "https://github.com/acme/alpha.git"
    assert sha in remote.log()


@pytest.mark.contract
def test_T09_human_commit_gets_note(dev_user, bare_remote):  # CMP-013
    dev = dev_user(unique_email(), login=False, notes_backend="git_notes")
    repo = dev.clone(bare_remote("acme/alpha"))
    sha = dev.commit(repo, "human only", {"a.txt": "one\ntwo\n"})
    attestations, metadata = parse_note(dev.wait_note_local(repo, sha))
    # The pinned 1.7.7 writes `h_<hash>` human attestation lines and a `humans` map for human lines (docs/questions/T09-q1.md):
    # what matters for D38 is that a note exists and attributes nothing to an agent.
    assert metadata["schema_version"] == "authorship/3.0.0"
    assert metadata["prompts"] == {}
    assert metadata.get("sessions", {}) == {}
    assert all(
        entry.startswith("h_") for _, entries in attestations for entry, _ in entries
    ), attestations


@pytest.mark.contract
def test_T09_fake_agent_ai_note(dev_user, bare_remote, fake_agent):  # CMP-013
    dev = dev_user(unique_email(), login=False, notes_backend="git_notes")
    repo = dev.clone(bare_remote("acme/alpha"))
    dev.commit(repo, "base", {"README.md": "base\n"})
    agent = fake_agent(dev, repo)
    agent.write("src/a.py", "".join(f"print({i})\n" for i in range(5)))
    # A human edit to ANOTHER file needs `human_edit` (a known_human checkpoint); without it the pinned client
    # attributes the lines to the AI session (see tests/e2e/README.md, "Human lines in a mixed commit").
    dev.human_edit(repo, "notes.txt", "human line 1\nhuman line 2\n")
    sha = dev.commit(repo, "ai and human")
    attestations, metadata = parse_note(dev.wait_note_local(repo, sha))
    by_file = dict(attestations)
    assert any(
        entry.startswith(agent.session_key + "::t_") and lines == "1-5"
        for entry, lines in by_file["src/a.py"]
    ), attestations
    assert len(by_file["notes.txt"]) == 1
    entry, lines = by_file["notes.txt"][0]
    assert entry.startswith("h_") and lines == "1-2", attestations
    assert entry in metadata["humans"]
    session = metadata["sessions"][agent.session_key]
    assert session["agent_id"]["tool"] == "claude"
    assert session["agent_id"]["id"] == agent.session_id


def test_T09_fake_agent_same_file_human_lines_limit(
    dev_user, bare_remote, fake_agent
):  # CMP-013
    # Pins what the pinned 1.7.7 really does (docs/questions/T09-q3.md): human lines appended to a file the agent
    # wrote stay attributed to the AI session, even after `checkpoint human` or `known_human`. If this starts
    # failing, upstream changed and `human_edit` may now work for the same file too.
    dev = dev_user(unique_email(), login=False, notes_backend="git_notes")
    repo = dev.clone(bare_remote("acme/alpha"))
    dev.commit(repo, "base", {"README.md": "base\n"})
    agent = fake_agent(dev, repo)
    five = "".join(f"print({i})\n" for i in range(5))
    agent.write("src/a.py", five)
    dev.human_edit(repo, "src/a.py", five + "human a\nhuman b\n")
    sha = dev.commit(repo, "same file")
    attestations, _ = parse_note(dev.wait_note_local(repo, sha))
    entries = dict(attestations)["src/a.py"]
    assert sorted(lines for _, lines in entries) == ["1-5", "6-7"], attestations
    assert all(e.startswith(agent.session_key + "::t_") for e, _ in entries)


def test_T09_client_bin_override(dev_user, monkeypatch, tmp_path):  # CMP-011
    wrapper = tmp_path / "git-ai-wrapper"
    wrapper.write_text(
        '#!/bin/sh\nif [ "$1" = "--version" ]; then echo override; exit 0; fi\nexec /usr/local/bin/git-ai "$@"\n'
    )
    wrapper.chmod(0o755)
    monkeypatch.setenv("E2E_CLIENT_GITAI_BIN", str(wrapper))
    overridden = dev_user(unique_email(), login=False, notes_backend="git_notes")
    assert "override" in overridden.git_ai("--version").stdout
    monkeypatch.delenv("E2E_CLIENT_GITAI_BIN")
    stock = dev_user(unique_email(), login=False, notes_backend="git_notes")
    assert "1.7.7" in stock.git_ai("--version").stdout


@pytest.mark.contract
def test_T09_dev_user_login(dev_user):  # CMP-001
    # Skips with a clear reason until T10 (dev-login) and T11 (install nonce) exist.
    email = unique_email()
    dev = dev_user(email)
    assert email in dev.whoami()


# ---- database helpers, orgs ----------------------------------------------------------------------------


def test_T09_ch_pg_helpers(pg_query, ch_query):
    assert pg_query("select 1 as x") == [{"x": 1}]
    assert ch_query("select 1 as x") == [{"x": 1}]
    assert ch_query("select {n:UInt8} as x", {"n": 7}) == [{"x": 7}]


@pytest.fixture
def org_gone_after_teardown(pg_query):
    """Listed before `org` in the test signature, so its teardown runs after the org fixture's (G39 item 8)."""
    created = []
    yield created
    for org_id in created:
        assert pg_query("select 1 from orgs where id = %s", (org_id,)) == []
        assert (
            pg_query("select 1 from job_schedules where org_id = %s", (org_id,)) == []
        )


def test_T09_org_fixture(org_gone_after_teardown, org, pg_query):  # ORG-001
    slug = f"globex{uuid.uuid4().hex[:6]}"
    created = org(slug, entra_groups=["grp-globex"], settings={"min_team_size": 3})
    org_gone_after_teardown.append(created["id"])
    assert created["slug"] == slug
    assert pg_query("select slug from orgs where id = %s", (created["id"],)) == [
        {"slug": slug}
    ]
    assert pg_query(
        "select group_id from org_entra_groups where org_id = %s", (created["id"],)
    ) == [{"group_id": "grp-globex"}]
    assert pg_query(
        "select value from settings where org_id = %s and key = 'min_team_size'",
        (created["id"],),
    ) == [{"value": 3}]
    assert (
        pg_query(
            "select count(*) as n from job_schedules where org_id = %s",
            (created["id"],),
        )[0]["n"]
        > 0
    )


# ---- mock Entra, OIDC, Graph, Mailpit (OPS-020) --------------------------------------------------------


def test_T09_mock_entra_oidc_flow():  # OPS-020
    tenant_issuer = f"{MOCK_ENTRA_URL}/00000000-0000-0000-0000-00000000e17a/v2.0"
    with direct_client() as client:
        for issuer in (tenant_issuer, f"{MOCK_ENTRA_URL}/oidc"):
            discovery = client.get(f"{issuer}/.well-known/openid-configuration").json()
            assert discovery["issuer"] == issuer
            jwks = client.get(discovery["jwks_uri"]).json()
            redirect = client.get(
                discovery["authorization_endpoint"],
                params={
                    "client_id": "c1",
                    "redirect_uri": "https://app.test/cb",
                    "response_type": "code",
                    "state": "st",
                    "nonce": "nn",
                    "login_hint": "alice@acme.test",
                },
                follow_redirects=False,
            )
            assert redirect.status_code == 302
            location = httpx.URL(redirect.headers["location"])
            assert location.params["state"] == "st"
            token = client.post(
                discovery["token_endpoint"],
                data={
                    "grant_type": "authorization_code",
                    "code": location.params["code"],
                    "client_id": "c1",
                },
            ).json()
            claims = jwt_claims(token["id_token"])
            assert claims["email"] == "alice@acme.test"
            assert claims["email_verified"] is True
            assert claims["aud"] == "c1"
            assert claims["iss"] == issuer
            assert claims["nonce"] == "nn"
            assert verify_rs256(token["id_token"], jwks)


GRAPH_USERS = [
    {
        "id": "u1",
        "mail": "alice@acme.test",
        "displayName": "Alice",
        "accountEnabled": True,
    },
    {
        "id": "u2",
        "mail": "bob@acme.test",
        "displayName": "Bob",
        "accountEnabled": False,
    },
    {
        "id": "u3",
        "mail": "carol@acme.test",
        "displayName": "Carol",
        "accountEnabled": True,
    },
]
# eng-team-alpha is a member of eng-team-platform (nested groups, IDN-005)
GRAPH_GROUPS = [
    {
        "id": "g-platform",
        "displayName": "eng-team-platform",
        "members": ["g-alpha", "u2"],
        "owners": ["u2"],
    },
    {"id": "g-alpha", "displayName": "eng-team-alpha", "members": ["u1", "u3"]},
    {"id": "g-other", "displayName": "other-group", "members": ["u1"]},
]
GRAPH = f"{MOCK_ENTRA_URL}/graph/v1.0"


def ids(response):
    assert response.status_code == 200, response.text
    return [item["id"] for item in response.json()["value"]]


def test_T09_mock_entra_graph(mock_entra):  # OPS-020
    mock_entra.set_graph(users=GRAPH_USERS, groups=GRAPH_GROUPS)
    with direct_client() as client:
        users = client.get(f"{GRAPH}/users").json()["value"]
        assert {u["mail"]: u["accountEnabled"] for u in users} == {
            "alice@acme.test": True,
            "bob@acme.test": False,
            "carol@acme.test": True,
        }
        assert client.get(f"{GRAPH}/users/u1").json()["displayName"] == "Alice"
        assert ids(client.get(f"{GRAPH}/groups/g-platform/owners")) == ["u2"]
        # direct members: users only here, nested groups under members/microsoft.graph.group
        assert ids(client.get(f"{GRAPH}/groups/g-platform/members")) == ["u2"]
        assert ids(
            client.get(f"{GRAPH}/groups/g-platform/members/microsoft.graph.group")
        ) == ["g-alpha"]
        # transitive members and transitive group ids (T10 calls)
        assert sorted(
            ids(
                client.get(
                    f"{GRAPH}/groups/g-platform/transitiveMembers/microsoft.graph.user"
                )
            )
        ) == [
            "u1",
            "u2",
            "u3",
        ]
        assert sorted(
            ids(
                client.get(
                    f"{GRAPH}/users/u1/transitiveMemberOf/microsoft.graph.group",
                    params={"$select": "id", "$top": 999},
                )
            )
        ) == ["g-alpha", "g-other", "g-platform"]
        only_id = client.get(
            f"{GRAPH}/users/u2/transitiveMemberOf/microsoft.graph.group",
            params={"$select": "id"},
        ).json()["value"]
        assert [set(g) - {"@odata.type"} for g in only_id] == [{"id"}]
        # groupsWithPrefix: $filter=startswith, ConsistencyLevel tolerated
        prefixed = client.get(
            f"{GRAPH}/groups",
            params={
                "$filter": "startswith(displayName,'eng-team')",
                "$select": "id,displayName",
                "$top": 999,
            },
            headers={"ConsistencyLevel": "eventual"},
        )
        assert sorted(ids(prefixed)) == ["g-alpha", "g-platform"]
        assert mock_entra.requests()[-1]["headers"]["consistencylevel"] == "eventual"


def test_T09_mock_entra_graph_paging_and_errors(mock_entra):  # OPS-020
    mock_entra.set_graph(users=GRAPH_USERS, groups=GRAPH_GROUPS, page_size=2)
    with direct_client() as client:
        first = client.get(f"{GRAPH}/users").json()
        assert len(first["value"]) == 2
        second = client.get(
            first["@odata.nextLink"]
        ).json()  # nextLink is followed as given
        assert [u["id"] for u in first["value"] + second["value"]] == ["u1", "u2", "u3"]
        assert "@odata.nextLink" not in second
        # errors are Graph-shaped, not FastAPI's {"detail": ...}
        missing = client.get(f"{GRAPH}/users/nope")
        assert missing.status_code == 404
        assert missing.json()["error"]["code"] == "Request_ResourceNotFound"
        assert "detail" not in missing.json()
        assert client.get(f"{GRAPH}/nothing-here").json()["error"]["code"]
        assert client.get(f"{GRAPH}/groups", params={"$filter": "x eq 1"}).json()[
            "error"
        ]["code"]


def test_T09_mock_entra_graph_failure_injection(mock_entra):  # OPS-020
    mock_entra.set_graph(users=GRAPH_USERS, groups=GRAPH_GROUPS)
    with direct_client() as client:
        mock_entra.fail(503)
        down = client.get(f"{GRAPH}/users")
        assert down.status_code == 503
        assert down.json()["error"]["code"]
        mock_entra.fail(429, retry_after=7)
        throttled = client.get(f"{GRAPH}/users")
        assert throttled.status_code == 429
        assert throttled.headers["retry-after"] == "7"
        mock_entra.heal()
        assert len(ids(client.get(f"{GRAPH}/users"))) == 3
        mock_entra.fail(503)
        assert (
            client.get(f"{MOCK_ENTRA_URL}/_mock/health").status_code == 200
        )  # /_mock is never failed


def test_T09_mock_entra_login(stack, oidc_login):  # OPS-020
    email = unique_email("alice")
    session = oidc_login(email)
    assert session.get("/v1/session").json()["email"] == email


def test_T09_mailbox(mailbox):
    address = unique_email("x")
    message = EmailMessage()
    message["From"] = "gitai@localtest.me"
    message["To"] = address
    message["Subject"] = "Your sign-in code"
    message.set_content("Your code is 123456\n")
    with smtplib.SMTP("mailpit", 1025, timeout=10) as smtp:
        smtp.send_message(message)
    latest = mailbox.latest(address)
    assert latest["Subject"] == "Your sign-in code"
    assert mailbox.code_for(address) == "123456"


# ---- OTLP replay tool (OPS-020) ------------------------------------------------------------------------


class _Collector(BaseHTTPRequestHandler):
    received: ClassVar[list] = []

    def do_POST(self):
        body = self.rfile.read(int(self.headers["Content-Length"]))
        _Collector.received.append(
            (self.path, self.headers.get("Authorization"), json.loads(body))
        )
        self.send_response(200)
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *args):
        pass


def test_T09_otlp_replay_tool(tmp_path):  # OPS-020
    old_ns = 1_700_000_000_000_000_000
    metric = {
        "resourceMetrics": [
            {
                "scopeMetrics": [
                    {
                        "metrics": [
                            {
                                "sum": {
                                    "dataPoints": [
                                        {"timeUnixNano": str(old_ns), "asInt": "1"}
                                    ]
                                }
                            }
                        ]
                    }
                ]
            }
        ]
    }
    log = {
        "resourceLogs": [
            {
                "scopeLogs": [
                    {"logRecords": [{"timeUnixNano": str(old_ns + 5_000_000_000)}]}
                ]
            }
        ]
    }
    fixture = tmp_path / "session.jsonl"
    fixture.write_text(json.dumps(metric) + "\n" + json.dumps(log) + "\n")
    _Collector.received = []
    server = HTTPServer(("127.0.0.1", 0), _Collector)
    thread = threading.Thread(target=server.serve_forever, daemon=True)
    thread.start()
    try:
        before = datetime.now(UTC).timestamp()
        run = subprocess.run(
            [
                sys.executable,
                str(REPLAY),
                "--base-url",
                f"http://127.0.0.1:{server.server_port}",
                "--token",
                "tok",
                str(fixture),
            ],
            check=False,
            capture_output=True,
            text=True,
        )
    finally:
        server.shutdown()
    assert run.returncode == 0, run.stderr
    assert [(p, a) for p, a, _ in _Collector.received] == [
        ("/v1/otlp/v1/metrics", "Bearer tok"),
        ("/v1/otlp/v1/logs", "Bearer tok"),
    ]
    sent_metric = int(
        _Collector.received[0][2]["resourceMetrics"][0]["scopeMetrics"][0]["metrics"][
            0
        ]["sum"]["dataPoints"][0]["timeUnixNano"]
    )
    sent_log = int(
        _Collector.received[1][2]["resourceLogs"][0]["scopeLogs"][0]["logRecords"][0][
            "timeUnixNano"
        ]
    )
    assert sent_log - sent_metric == 5_000_000_000  # the spacing is kept
    assert sent_log / 1e9 >= before - 1  # the latest timestamp is shifted to now


def test_T09_otlp_replay(stack, ch_query, wait_for):  # OPS-020
    """The replay tool posts the T18 fixtures through the OTLP proxy with the shared JWT (T19) and rows arrive."""
    from test_T19_otel_tokens import SESSION_ID, shared_token

    count_sql = (
        "SELECT count() AS n FROM gitai.otel_metrics_sum "
        "WHERE Attributes['session.id'] = {s:String}"
    )
    before = ch_query(count_sql, {"s": SESSION_ID})[0]["n"]
    run = subprocess.run(
        [
            sys.executable,
            str(REPLAY),
            "--base-url",
            stack.base_url,
            "--token",
            shared_token(),
        ],
        check=False,
        capture_output=True,
        text=True,
    )
    assert run.returncode == 0, run.stdout + run.stderr
    wait_for(
        lambda: ch_query(count_sql, {"s": SESSION_ID})[0]["n"] > before,
        timeout=60,
        message="replayed metrics did not reach gitai.otel_metrics_sum",
    )

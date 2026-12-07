"""T27 e2e: GitHub accounts resolve to people through the full stack (GH-034, GH-036, GH-037, GH-038, GH-039, GH-031).

The stack is shared with other tests and runs: the test resets only its own GitHub user ids (501 to 503 and 900 from the
mock-github route files `t27_*.json`, and 77 for the OAuth link) and reads only rows that mention them. Webhooks come
from `tests/fixtures/github`, commits of the bob PR from a runtime mock-github route, and `identity_sync` is triggered by
a `member` webhook (GH-039, 09 section 6.3).
"""

import hashlib
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4

IDS = (501, 502, 503, 900)
ALICE = {"login": "alice", "id": 501, "type": "User"}
BOB = {"login": "bob", "id": 502, "type": "User"}
CAROL = {"login": "carol", "id": 503, "type": "User"}
BOT = {"login": "copilot-swe-agent[bot]", "id": 900, "type": "Bot"}


def sha(run, name):
    return hashlib.sha1(f"t27-{run}-{name}".encode()).hexdigest()


def pr_patch(run, number, user=None):
    pull_request = {
        "number": number,
        "id": 5_000_000 + number,
        "head": {"sha": sha(run, "head")},
        "base": {"sha": sha(run, "base")},
        "updated_at": "2026-11-20T10:00:00Z",
    }
    if user is not None:
        pull_request["user"] = user
    return {"number": number, "pull_request": pull_request}


def commit(run, name, author, email):
    return {
        "sha": sha(run, name),
        "author": author,
        "commit": {
            "author": {"email": email, "date": "2026-11-19T09:00:00Z"},
            "committer": {"email": email, "date": "2026-11-19T09:00:00Z"},
            "message": f"Commit {name}",
        },
        "parents": [],
    }


def jobs_open(pg_query, run):
    return pg_query(
        "SELECT count(*) AS n FROM jobs WHERE dedupe_key LIKE %s AND status <> 'done'",
        (f"delivery:t27-{run}-%",),
    )[0]["n"]


def test_T27_review_resolves_to_person(
    stack, github_webhook, mock_github, pg_query, wait_for
):
    """GH-034, GH-036, GH-038, GH-039, GH-031: SAML links alice, commit correlation links bob, carol and the bot stay open."""
    run = uuid4().hex[:8]
    base = 100_000 + int(run, 16) % 400_000
    alice_pr, bob_pr = base, base + 400_000
    delivery = lambda name: f"t27-{run}-{name}"
    alice = stack.session("alice@acme.example")
    bob = stack.session("bob@acme.example")
    pg_query("DELETE FROM github_accounts WHERE github_user_id = ANY(%s)", (list(IDS),))
    mock_github.add_route(
        "GET",
        f"/repos/acme/alpha/pulls/{bob_pr}/commits",
        [commit(run, "b1", {"id": 502, "login": "bob"}, "Bob@acme.example")],
    )

    def post(event, payload_file, name, patch):
        response = github_webhook(
            event, payload_file, patch=patch, delivery_id=delivery(name)
        )
        assert response.status_code == 202, (name, response.text)

    assert github_webhook("installation", "created.json").status_code in (200, 202)
    post("pull_request", "opened.json", "alice-pr", pr_patch(run, alice_pr, ALICE))
    post("pull_request", "opened.json", "bob-pr", pr_patch(run, bob_pr, BOB))
    for index, (reviewer, target) in enumerate(
        [(ALICE, bob_pr), (CAROL, alice_pr), (BOT, alice_pr)]
    ):
        post(
            "pull_request_review",
            "approved.json",
            f"review-{index}",
            {
                "review": {
                    "id": 7_000_000 + base + index,
                    "user": reviewer,
                    "commit_id": sha(run, "head"),
                    "submitted_at": "2026-11-20T10:10:00Z",
                },
                **pr_patch(run, target),
            },
        )
    wait_for(
        lambda: jobs_open(pg_query, run) == 0,
        timeout=90,
        message="the webhook jobs of the run are done",
    )
    assert pg_query(
        "SELECT count(*) AS n FROM pr_reviews WHERE github_review_id BETWEEN %s AND %s",
        (7_000_000 + base, 7_000_000 + base + 2),
    ) == [{"n": 3}]

    # GH-039: a member webhook queues identity_sync {scope: all}
    member = github_webhook("member", "added.json", delivery_id=delivery("member"))
    assert member.status_code == 202

    def linked():
        rows = pg_query(
            "SELECT github_user_id, person_id, link_source FROM github_accounts WHERE github_user_id = ANY(%s)",
            (list(IDS),),
        )
        by_id = {r["github_user_id"]: r for r in rows}
        both = (
            len(rows) == len(IDS)
            and by_id[501]["person_id"]
            and by_id[502]["person_id"]
        )
        return by_id if both else None

    accounts = wait_for(linked, timeout=90, message="alice and bob are linked")
    assert str(accounts[501]["person_id"]) == alice.person_id
    assert accounts[501]["link_source"] == "saml"
    assert str(accounts[502]["person_id"]) == bob.person_id
    assert accounts[502]["link_source"] == "commit_email"
    assert accounts[503]["person_id"] is None and accounts[503]["link_source"] is None
    assert accounts[900]["person_id"] is None

    # GH-034: the review by user 501 resolves to alice's email
    resolved = pg_query(
        "SELECT p.primary_email FROM pr_reviews r JOIN github_accounts g ON g.github_user_id = r.reviewer_github_user_id "
        "JOIN people p ON p.id = g.person_id WHERE r.github_review_id = %s",
        (7_000_000 + base,),
    )
    assert resolved == [{"primary_email": "alice@acme.example"}]
    # GH-031: the PR authors follow the links
    authors = pg_query(
        "SELECT number, author_person_id FROM pull_requests WHERE number IN (%s, %s)",
        (alice_pr, bob_pr),
    )
    assert {r["number"]: str(r["author_person_id"]) for r in authors} == {
        alice_pr: alice.person_id,
        bob_pr: bob.person_id,
    }
    # GH-038 and the definition of done: only carol is left in the queue, no bots
    queue = pg_query(
        "SELECT label FROM v_identity_queue WHERE kind = 'github_login' AND key = ANY(%s)",
        (["501", "502", "503", "900"],),
    )
    assert {r["label"] for r in queue} == {"carol"}


def test_T27_oauth_link(stack, mock_github, pg_query):
    """GH-037: the user's own GitHub link through mock-github; the state is single use and no token is stored."""
    run = uuid4().hex[:8]
    dave = stack.session(f"dave-{run}@acme.example")
    pg_query("DELETE FROM github_accounts WHERE github_user_id = 77")
    started = dave.get("/v1/github/link/start")
    assert started.status_code == 302
    target = urlsplit(started.headers["location"])
    assert f"{target.scheme}://{target.netloc}{target.path}" == (
        "http://mock-github:8080/login/oauth/authorize"
    )
    query = parse_qs(target.query)
    assert query["client_id"] == ["test-oauth-client"]
    assert query["redirect_uri"] == [f"{stack.base_url}/v1/github/link/callback"]
    state = query["state"][0]

    done = dave.get(f"/v1/github/link/callback?code=mock-code&state={state}")
    assert done.status_code == 302 and done.headers["location"] == "/me?github=linked"
    rows = pg_query(
        "SELECT g.link_source, g.login, p.primary_email FROM github_accounts g JOIN people p ON p.id = g.person_id "
        "WHERE g.github_user_id = 77"
    )
    assert rows == [
        {
            "link_source": "user_oauth",
            "login": "dave-gh",
            "primary_email": f"dave-{run}@acme.example",
        }
    ]
    replay = dave.get(f"/v1/github/link/callback?code=mock-code&state={state}")
    assert replay.status_code == 400
    assert replay.json()["error"]["code"] == "invalid_request"
    # the exchange reached mock-github with the user's own token, which is kept nowhere (definition of done)
    seen = [r for r in mock_github.requests() if r["path"] == "/user"]
    assert (
        seen and seen[0]["headers"]["authorization"] == "Bearer gho_mock_t27_user_token"
    )
    for table in ("github_accounts", "audit_log", "oauth_link_states"):
        assert (
            pg_query(
                f"SELECT count(*) AS n FROM {table} t WHERE t::text LIKE '%gho_%'"
            )[0]["n"]
            == 0
        ), table

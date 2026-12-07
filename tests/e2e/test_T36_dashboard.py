"""T36 e2e: the dashboard routes (`/v1/repos`, `/v1/teams`, `/v1/prs/{id}`, `/v1/prs/{id}/attribution`, `/v1/me`) and the
worker job `pr_attribution_render`, through the full stack with the stock pinned git-ai.

Implements DSH-018, DSH-022, DSH-023, DSH-024, FUN-012, FUN-013, FUN-014, ORG-006, PRV-006, PRV-013. The PRs are the
T34 `Funnel` ones (alice's agent writes AI lines, GitHub's merge is simulated with plain git in a platform clone and
announced with the `push` and `pull_request` fixtures); this file adds the reads of the dashboard API on top. The blob
the job writes is read straight from Azurite (container `cache`). Every test has its own PR, people and history.
"""

import json
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from test_I1_scenarios import _blob_get
from test_T34_funnel import JOB_TIMEOUT, Funnel
from test_T35_cube import Tenant, ch_clear, ch_insert

PERSON_KEYS = {
    "person_id",
    "author_person_id",
    "owner_person_id",
    "email",
    "author",
    "login",
    "display_name",
}


@pytest.fixture
def ctx(request):
    """The harness fixtures a Funnel needs, by name."""
    names = (
        "dev_user",
        "bare_remote",
        "fake_agent",
        "github_webhook",
        "mock_github",
        "pg_query",
        "ch_query",
        "wait_for",
    )
    return {name: request.getfixturevalue(name) for name in names}


def api(session, path, slug=None):
    headers = {"X-Gitai-Org": slug} if slug else {}
    return session.get(path, headers=headers)


def admin_session(stack):
    """A new org admin session: the harness's cached `stack.admin` can be expired or revoked by an earlier test of a whole run."""
    return stack.session(f"admin-{uuid4().hex[:8]}@acme.test", role="admin")


def default_slug(stack):
    return admin_session(stack).get("/v1/session").json()["org"]["slug"]


def member_of(stack, label="member"):
    return stack.session(f"{label}-{uuid4().hex[:8]}@acme.test")


def keys_of(value, found=None):
    found = set() if found is None else found
    if isinstance(value, dict):
        for key, inner in value.items():
            found.add(key)
            keys_of(inner, found)
    elif isinstance(value, list):
        for inner in value:
            keys_of(inner, found)
    return found


def wait_attribution(ctx, session, pr_id, slug=None):
    """Poll `GET /v1/prs/{id}/attribution` the way the web does: 202 `pending` until the worker has rendered it."""

    def ready():
        response = api(session, f"/v1/prs/{pr_id}/attribution", slug)
        if response.status_code == 202:
            assert response.json() == {"status": "pending"}, response.text
            return None
        assert response.status_code == 200, response.text
        return response.json()

    return ctx["wait_for"](
        ready, timeout=JOB_TIMEOUT, interval=2, message="the attribution is rendered"
    )


def kinds(attribution):
    counts = {"ai": 0, "human": 0, "untracked": 0}
    for entry in attribution["files"]:
        for line in entry["lines"]:
            counts[line["kind"]] += 1
    return counts


def settled_merge(ctx, pr, method):
    """The merge has been reconciled and T34 has computed the PR's share, so the landed commits are tracked."""
    pr.merge(method)
    pr.wait_final()
    ctx["wait_for"](
        lambda: pr.shares()["landed_lines"] is not None, timeout=60, message="shares"
    )
    return pr


def blob_key(pr, sha):
    return f"pr-attribution/{pr.org_id}/{pr.pr_id}/{sha}.json"


# ---- repos and teams ---------------------------------------------------------------------------------------------


def test_T36_repos_list(stack, org, pg_query):
    """DSH-023: 2 repos, 1 archived: the list has 1, sorted; with include_archived=true both."""
    slug = f"t36repos-{uuid4().hex[:6]}"
    record = org(slug, directory_source="manual")
    for name, archived in (("zeta", False), ("alpha-old", True), ("alpha", False)):
        key = f"https://github.com/acme/{name}-{slug}"
        pg_query(
            "INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key, archived) "
            "VALUES (gen_random_uuid(), %s, 'github', %s, %s, %s, %s, %s)",
            (
                record["id"],
                f"{slug}-{name}",
                f"acme/{name}",
                key,
                key.lower(),
                archived,
            ),
        )
    session = stack.session(
        f"viewer-{uuid4().hex[:6]}@t36.test",
        orgs=[{"slug": slug, "role": "member", "teams": []}],
    )
    shown = api(session, "/v1/repos", slug)
    assert shown.status_code == 200, shown.text
    assert [r["full_name"] for r in shown.json()["repos"]] == [
        "acme/alpha",
        "acme/zeta",
    ]
    first = shown.json()["repos"][0]
    assert set(first) == {
        "id",
        "full_name",
        "url",
        "default_branch",
        "archived",
        "private",
        "last_fetched_at",
    }
    assert first["url"].startswith("https://github.com/acme/alpha")
    everything = api(session, "/v1/repos?include_archived=true", slug).json()["repos"]
    assert [r["full_name"] for r in everything] == [
        "acme/alpha",
        "acme/alpha-old",
        "acme/zeta",
    ]


def test_T36_teams_hierarchy(stack, org, pg_query):
    """DSH-023, PRV-009, D47: team B (3 members, parent A of 5), min_team_size 5: B is reported as A."""
    slug = f"t36teams-{uuid4().hex[:6]}"
    record = org(slug, directory_source="manual")
    people = []
    for team, count in (("A", 5), ("B", 3), ("C", 2)):
        for i in range(count):
            people.append(
                stack.session(
                    f"{team.lower()}{i}-{uuid4().hex[:6]}@t36.test",
                    orgs=[{"slug": slug, "role": "member", "teams": [team]}],
                )
            )
    pg_query(
        "UPDATE teams SET parent_team_id = (SELECT id FROM teams WHERE org_id = %s AND name = 'A') "
        "WHERE org_id = %s AND name = 'B'",
        (record["id"], record["id"]),
    )
    response = api(people[0], "/v1/teams", slug)
    assert response.status_code == 200, response.text
    teams = {t["name"]: t for t in response.json()["teams"]}
    a, b = teams["A"], teams["B"]
    assert (a["member_count"], a["reported_as_parent"]) == (5, False)
    assert b["parent_team_id"] == a["id"] and b["member_count"] == 3
    assert b["effective_team_id"] == a["id"] and b["reported_as_parent"] is True
    # C has two members and no parent: nothing reaches the minimum, so it is not listed
    assert "C" not in teams
    assert "email" not in keys_of(response.json())


# ---- one PR ------------------------------------------------------------------------------------------------------


def claim_authorship(ctx, pr):
    """PRV1: a PR's session key, agent and model are shown to a member only when every author of the PR is known and
    visible to them (an unresolved author fails closed). The T34 fixtures name GitHub's author by the fixed address
    alice@acme.example. Alone, no person owns it; in a whole run an earlier test (T27, I3) signs that address in, and the
    identity sync then resolves the PR and its commits to THAT person, so the rows are set to this test's alice whatever
    they hold now (only this PR's rows)."""
    alice = pr.alice.session.person_id
    pg = ctx["pg_query"]
    pg(
        "UPDATE pull_requests SET author_person_id = %s WHERE id = %s",
        (alice, pr.pr_id),
    )
    pg(
        "UPDATE repo_commits SET author_person_id = %s WHERE repo_id = %s "
        "AND commit_sha IN (SELECT commit_sha FROM pr_landed_commits WHERE pr_id = %s)",
        (alice, pr.repo_id, pr.pr_id),
    )


def _scripted(ctx, name, method):
    """100 AI lines, the developer deletes 30 of them in commit 2, merge (the T34 script)."""
    pr = Funnel(name, ctx).start(ai_lines=100)
    pr.wait_snapshot(pr.heads[0])
    pr.delete_lines(keep=70)
    pr.wait_snapshot(pr.heads[1])
    settled_merge(ctx, pr, method)
    claim_authorship(ctx, pr)
    return pr


@pytest.mark.parametrize(
    ("name", "method"),
    [("alpha", "merge"), ("beta", "squash")],
    ids=["merge", "squash"],
)
def test_T36_pr_summary(stack, ctx, name, method):
    """DSH-024: a merged PR (merge commit, squash): state, merge method, the funnel 100 / 70 / 30, the share and coverage."""
    pr = _scripted(ctx, name, method)
    response = api(pr.alice.session, f"/v1/prs/{pr.pr_id}")
    assert response.status_code == 200, response.text
    body = response.json()
    assert body["state"] == "merged" and body["merge_method"] == method, body
    assert body["id"] == pr.pr_id and body["number"] == pr.number, body
    assert body["repo_full_name"] == f"acme/{name}", body
    assert body["funnel"] == {
        "peak_ai_lines": 100,
        "landed_ai_lines": 70,
        "rejected_ai_lines": 30,
    }, body
    assert body["ai_share_landed"] == pytest.approx(1.0), body
    assert body["coverage"] is not None and 0 < body["coverage"] <= 1, body
    assert body["merged_at"] is not None and body["head_sha"] == pr.heads[-1], body
    assert [s["session_key"] for s in body["sessions"]] == [pr.session_key], body
    assert PERSON_KEYS.isdisjoint(keys_of(body)), body


def test_T36_pr_unknown(stack):
    """DSH-024: a random id is 404 not_found."""
    response = admin_session(stack).get(f"/v1/prs/{uuid4()}")
    assert response.status_code == 404, response.text
    assert response.json()["error"]["code"] == "not_found", response.text


def test_T36_pr_sessions_can_open(stack, ctx):
    """DSH-020 support, FUN-013 (09 section 10 G34 item 10): P1's session; called by P1, member P2, an org admin, a
    platform superuser and a platform analyst: true, false, true, true, false. The owner id is never returned."""
    pr = Funnel("alpha", ctx).start(ai_lines=20)
    claim_authorship(ctx, pr)
    p1 = pr.alice.session.person_id
    ch_insert(
        "fact_session_events",
        [
            {
                "org_id": pr.org_id,
                "event_ts": "2026-11-10T09:00:00.000Z",
                "received_at": "2026-11-10T09:00:01.000Z",
                "person_id": p1,
                "session_id": pr.session_key,
                "event_key": f"t36-{uuid4().hex}",
                "tool": "claude_code",
                "excluded": 0,
                "raw_json": "{}",
            }
        ],
    )
    ctx["wait_for"](
        lambda: api(pr.alice.session, f"/v1/prs/{pr.pr_id}").json()["sessions"],
        timeout=120,
        message="the PR lists its sessions",
    )
    slug = default_slug(stack)
    callers = {
        "owner": (pr.alice.session, None, True),
        "member": (member_of(stack, "p2"), None, False),
        "admin": (admin_session(stack), None, True),
        "superuser": (
            stack.session(f"su-{uuid4().hex[:6]}@t36.test", platform_role="superuser"),
            slug,
            True,
        ),
        "analyst": (
            stack.session(f"an-{uuid4().hex[:6]}@t36.test", platform_role="analyst"),
            slug,
            False,
        ),
    }
    # PRV2: an org admin, a platform superuser and a platform analyst read person-level data only inside an access window
    for who in ("admin", "superuser", "analyst"):
        session, header, _ = callers[who]
        opened = session.post(
            "/v1/admin/person-access",
            json={"reason": "T36 e2e: reading the sessions of a PR"},
            headers={"X-Gitai-Org": header or slug},
        )
        assert opened.status_code == 201, f"{who}: {opened.text}"
    for who, (session, header, expected) in callers.items():
        response = api(session, f"/v1/prs/{pr.pr_id}", header)
        assert response.status_code == 200, f"{who}: {response.text}"
        sessions = response.json()["sessions"]
        # PRV1: the key is null for a member who may not see the PR's author (P2 is not alice's manager)
        shown = None if who == "member" else pr.session_key
        assert [s["session_key"] for s in sessions] == [shown], who
        assert sessions[0]["can_open_transcript"] is expected, who
        assert p1 not in response.text, who


# ---- the line-by-line view ---------------------------------------------------------------------------------------


def test_T36_attribution_pending_then_ready(stack, ctx):
    """DSH-018, FUN-012, FUN-014: a squash-merged PR (35 AI lines of one session, 15 human): the first GET is 202, after
    the job it is 200 with 35 `ai` lines of that session, 15 `human` and `ai_share_landed` 0.7; the blob is in `cache`."""
    pr = Funnel("beta", ctx).start(ai_lines=35, human_lines=15)
    settled_merge(ctx, pr, "squash")
    claim_authorship(ctx, pr)
    first = api(pr.alice.session, f"/v1/prs/{pr.pr_id}/attribution")
    assert first.status_code == 202 and first.json() == {"status": "pending"}, (
        first.text
    )
    attribution = wait_attribution(ctx, pr.alice.session, pr.pr_id)
    counts = kinds(attribution)
    assert counts == {"ai": 35, "human": 15, "untracked": 0}, counts
    ai_lines = [
        line
        for entry in attribution["files"]
        for line in entry["lines"]
        if line["kind"] == "ai"
    ]
    assert {line["session_key"] for line in ai_lines} == {pr.session_key}
    assert all(line["agent"] and line["model"] for line in ai_lines), ai_lines[:2]
    assert attribution["ai_share_landed"] == pytest.approx(0.7), attribution
    assert attribution["state"] == "merged" and attribution["merge_method"] == "squash"
    assert [f["path"] for f in attribution["files"]] == sorted(
        f["path"] for f in attribution["files"]
    )
    assert PERSON_KEYS.isdisjoint(keys_of(attribution)), attribution
    # the blob itself, at the documented key (a merged PR is keyed by its merge commit)
    stored = _blob_get(blob_key(pr, pr.merge_sha), container="cache")
    assert stored.status_code == 200, stored.text
    blob = json.loads(stored.content)
    assert blob["files"] == attribution["files"]
    assert blob["ai_share_landed"] == attribution["ai_share_landed"]


def test_T36_attribution_merge_commit_pr(stack, ctx):
    """DSH-018: a PR merged with a merge commit in acme/alpha: its lines come from the PR's own commits and the share is
    the one computed from their notes (40 AI of 50 lines)."""
    pr = Funnel("alpha", ctx).start(ai_lines=40, human_lines=10)
    settled_merge(ctx, pr, "merge")
    attribution = wait_attribution(ctx, pr.alice.session, pr.pr_id)
    assert kinds(attribution) == {"ai": 40, "human": 10, "untracked": 0}, attribution
    assert attribution["ai_share_landed"] == pytest.approx(0.8), attribution
    assert attribution["merge_method"] == "merge"
    stored = _blob_get(blob_key(pr, pr.merge_sha), container="cache")
    assert stored.status_code == 200, stored.text


def test_T36_attribution_unknown_pr(stack):
    """FUN-012: a random id is 404 not_found."""
    response = admin_session(stack).get(f"/v1/prs/{uuid4()}/attribution")
    assert response.status_code == 404, response.text
    assert response.json()["error"]["code"] == "not_found", response.text


def test_T36_attribution_untracked(stack, ctx):
    """DSH-018, D10: a PR from a colleague without git-ai has no notes: every line is `untracked`, the share is null."""
    pr = Funnel("gamma", ctx).start(ai_lines=30, git_ai=False)
    pr.merge("squash")
    # T33 records the commit the merge landed; no note means no usable note for T24 to track, so nothing else to wait for
    ctx["wait_for"](
        lambda: pr.one(
            "SELECT 1 AS ok FROM pr_landed_commits WHERE pr_id = %s", (pr.pr_id,)
        ),
        timeout=120,
        message="the landed commit is recorded",
    )
    session = member_of(stack, "viewer")
    attribution = wait_attribution(ctx, session, pr.pr_id)
    assert kinds(attribution) == {"ai": 0, "human": 0, "untracked": 30}, attribution
    assert attribution["ai_share_landed"] is None, attribution


def test_T36_attribution_truncated(stack, ctx):
    """DSH-018: more than 20,000 changed lines: `truncated` is true and each file is listed with `lines: []`."""
    pr = Funnel("gamma", ctx).start(ai_lines=20_050, git_ai=False)
    session = member_of(stack, "viewer")
    attribution = wait_attribution(ctx, session, pr.pr_id)
    assert attribution["truncated"] is True, {
        k: v for k, v in attribution.items() if k != "files"
    }
    assert attribution["state"] == "open" and attribution["ai_share_landed"] is None
    assert [f["path"] for f in attribution["files"]] == ["src/plain.py"]
    assert all(f["lines"] == [] for f in attribution["files"])
    assert _blob_get(blob_key(pr, pr.heads[-1]), container="cache").status_code == 200


def test_T36_no_person_fields(stack, ctx):
    """PRV-013, DSH-018, FUN-013: no endpoint names a person, for a member who did not write the PR."""
    pr = Funnel("alpha", ctx).start(ai_lines=10)
    viewer = member_of(stack, "viewer")
    ctx["wait_for"](
        lambda: api(viewer, f"/v1/prs/{pr.pr_id}").json()["sessions"],
        timeout=120,
        message="the PR lists its sessions",
    )
    attribution = wait_attribution(ctx, viewer, pr.pr_id)
    responses = {
        "/v1/repos": api(viewer, "/v1/repos"),
        "/v1/teams": api(viewer, "/v1/teams"),
        "/v1/prs": api(viewer, "/v1/prs?limit=200"),
        f"/v1/prs/{pr.pr_id}": api(viewer, f"/v1/prs/{pr.pr_id}"),
    }
    for path, response in responses.items():
        assert response.status_code == 200, f"{path}: {response.text}"
        found = keys_of(response.json())
        assert PERSON_KEYS.isdisjoint(found), f"{path}: {found & PERSON_KEYS}"
    assert PERSON_KEYS.isdisjoint(keys_of(attribution))
    # the list names no author to someone who may not see that person
    listed = {p["pr_id"]: p for p in responses["/v1/prs"].json()["prs"]}
    assert pr.pr_id in listed and "author_person_id" not in listed[pr.pr_id]


# ---- /v1/me ------------------------------------------------------------------------------------------------------


def test_T36_me_both_flag_states(stack, org, pg_query, wait_for):
    """DSH-022, PRV-006: with `per_person_views` false, then true, member alice gets her own numbers (and only hers)."""
    slug = f"t36me-{uuid4().hex[:6]}"
    record = org(
        slug, directory_source="manual", settings={"low_coverage_threshold": 0.6}
    )
    tenant = Tenant(stack, record, slug)
    try:
        alice, alice_id = tenant.person("alice")
        bob, bob_id = tenant.person("bob")
        tenant.commit(f"a{uuid4().hex[:39]}", alice_id, 40, 10)
        tenant.commit(f"b{uuid4().hex[:39]}", bob_id, 10, 90)
        yesterday = (datetime.now(UTC) - timedelta(days=1)).strftime(
            "%Y-%m-%dT%H:%M:%S.000Z"
        )
        for person, session, cents in ((alice_id, "alice", 3), (bob_id, "bob", 7)):
            ch_insert(
                "fact_session_events",
                [
                    {
                        "org_id": record["id"],
                        "event_ts": yesterday,
                        "received_at": yesterday,
                        "person_id": person,
                        "session_id": f"t36-{session}-{uuid4().hex[:6]}",
                        "event_key": f"t36-{uuid4().hex}",
                        "tool": "codex",
                        "excluded": 0,
                        "raw_json": "{}",
                    }
                ],
            )
            ch_insert(
                "fact_token_usage",
                [
                    {
                        "org_id": record["id"],
                        "session_id": f"t36-cost-{session}",
                        "model": "gpt-5",
                        "speed": 0,
                        "bucket_ts": yesterday,
                        "emitted_seq": 1,
                        "received_at": yesterday,
                        "person_id": person,
                        "tool": "codex",
                        "est_cost_micro_usd": cents * 1_000_000,
                    }
                ],
            )
        for flag in (False, True):
            pg_query(
                "INSERT INTO settings (org_id, key, value) VALUES (%s, 'per_person_views', %s::jsonb) "
                "ON CONFLICT (org_id, key) DO UPDATE SET value = EXCLUDED.value",
                (record["id"], json.dumps(flag)),
            )
            # the first query of a cold Cube compiles every model and can outlast the client timeout: ask again
            response = wait_for(
                lambda: api(alice, "/v1/me", slug),
                timeout=180,
                interval=1,
                message="/v1/me answers",
            )
            assert response.status_code == 200, f"flag {flag}: {response.text}"
            body = response.json()
            assert body["session"]["person_id"] == alice_id, body
            assert body["display"] == {"low_coverage_threshold": 0.6}, body
            summary = body["summary"]
            assert summary["landed_ai_lines_30d"] == 40, summary
            assert summary["ai_share_landed_30d"] == pytest.approx(0.8), summary
            assert summary["coverage_30d"] == pytest.approx(1.0), summary
            assert summary["sessions_30d"] == 1, summary
            assert summary["api_equivalent_cost_30d"] == pytest.approx(3.0), summary
            assert bob_id not in response.text
            # bob sees his own numbers, not alice's
            other = api(bob, "/v1/me", slug).json()["summary"]
            assert other["landed_ai_lines_30d"] == 10, other
            assert other["api_equivalent_cost_30d"] == pytest.approx(7.0), other
    finally:
        ch_clear(record["id"])

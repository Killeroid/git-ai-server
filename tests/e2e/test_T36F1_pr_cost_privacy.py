"""T36F1 e2e: per-PR cost is person-adjacent (PRV-005, PRV-013, DSH-029, DSH-030).

`cost_usd`, `tokens`, `agents` and `models` of `GET /v1/prs` items are returned only to callers who may see the PR's
author (own PRs always, org admins, managers with `per_person_views` on); everyone else gets `null`. Each test has its
own org, people and PR rows (Postgres) and cost rows (ClickHouse), made through the harness fixtures only.
"""

from uuid import uuid4

from test_T35_cube import ch_clear, ch_insert

HIDDEN = {"cost_usd": None, "tokens": None, "agents": None, "models": None}


def seed_pr(pg_query, record, repo, author, number):
    """A merged PR by `author` (a person id or None) with cost 2.5 allocated to it."""
    pr_id = str(uuid4())
    session_key = f"s_{pr_id}"
    pg_query(
        "INSERT INTO pull_requests (id, org_id, repo_id, number, external_id, title, state, base_ref, head_ref, "
        "head_sha, merge_commit_sha, opened_at, merged_at, author_person_id) "
        "VALUES (%s, %s, %s, %s, %s, 'cost privacy', 'merged', 'main', 'feature', %s, %s, now(), now(), %s)",
        (
            pr_id,
            record["id"],
            repo,
            number,
            f"pr-{pr_id}",
            uuid4().hex + "00000000",
            uuid4().hex + "00000000",
            author,
        ),
    )
    if (
        author is not None
    ):  # the session is owned by the author (its first received event)
        ch_insert(
            "fact_session_events",
            [
                {
                    "org_id": record["id"],
                    "event_ts": "2026-11-10T09:00:00.000Z",
                    "received_at": "2026-11-10T09:00:01.000Z",
                    "person_id": author,
                    "session_id": session_key,
                    "external_session_id": "",
                    "parent_session_id": "",
                    "external_parent_session_id": "",
                    "tool": "claude_code",
                    "repo_url": "",
                    "event_key": f"{session_key}-1",
                    "external_event_id": "",
                    "external_parent_event_id": "",
                    "external_tool_use_id": "",
                    "trace_id": "",
                    "excluded": 0,
                    "raw_json": "{}",
                }
            ],
        )
    ch_insert(
        "fact_commit_cost",
        [
            {
                "org_id": record["id"],
                "repo_id": repo,
                "commit_sha": uuid4().hex + "00000000",
                "pr_id": pr_id,
                "session_key": session_key,
                "model": "m",
                "share": 1,
                "cost_usd": 2.5,
                "tokens": 100,
                "landed": 1,
                "computed_at": "2026-11-11T10:00:00.000Z",
            }
        ],
    )
    return pr_id


def make_org(org, pg_query, label):
    slug = f"t36f1{label}-{uuid4().hex[:6]}"
    record = org(slug, directory_source="manual")
    repo = str(uuid4())
    url = f"https://github.com/acme/{slug}"
    pg_query(
        "INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key) "
        "VALUES (%s, %s, 'github', %s, %s, %s, %s)",
        (repo, record["id"], slug, f"acme/{slug}", url, url),
    )
    return slug, record, repo


def person(stack, slug, label, role="member", teams=(), manages=()):
    session = stack.session(
        f"{label}-{uuid4().hex[:6]}@t36f1.test",
        orgs=[
            {"slug": slug, "role": role, "teams": list(teams), "manages": list(manages)}
        ],
    )
    return session, session.person_id


def listed(session, slug):
    response = session.get("/v1/prs?limit=200", headers={"X-Gitai-Org": slug})
    assert response.status_code == 200, response.text
    return {p["pr_id"]: p for p in response.json()["prs"]}


def open_window(session, slug):
    """PRV2: the admin's own access window (every person in the org, one hour)."""
    response = session.post(
        "/v1/admin/person-access",
        json={"reason": "T36F1 e2e: reading PR cost of other people"},
        headers={"X-Gitai-Org": slug},
    )
    assert response.status_code == 201, response.text


def test_T36F1_member_admin_manager_and_two_orgs(stack, org, pg_query):
    """Member: null on another person's PR, cost on their own; admin: cost; manager: only with per_person_views on."""
    slug, record, repo = make_org(org, pg_query, "a")
    _, other_record, other_repo = make_org(org, pg_query, "b")
    try:
        alice, alice_id = person(stack, slug, "alice")
        _, bob_id = person(stack, slug, "bob")
        admin, _ = person(stack, slug, "admin", role="admin")
        manager, _ = person(
            stack, slug, "mgr", role="manager", teams=("X",), manages=("X",)
        )
        _, mate_id = person(stack, slug, "mate", teams=("X",))
        mine = seed_pr(pg_query, record, repo, alice_id, 1)
        theirs = seed_pr(pg_query, record, repo, bob_id, 2)
        teammate = seed_pr(pg_query, record, repo, mate_id, 3)
        # another org's PR with cost: never in this org's list
        foreign = seed_pr(pg_query, other_record, other_repo, None, 1)

        for _ in range(2):  # run twice: stable
            seen = listed(alice, slug)
            assert seen[mine]["cost_usd"] == 2.5 and seen[mine]["tokens"] == 100
            assert seen[theirs].items() >= HIDDEN.items()
            assert foreign not in seen
        # PRV2: an admin sees another person's PR cost only inside an access window
        assert listed(admin, slug)[theirs].items() >= HIDDEN.items()
        open_window(admin, slug)
        assert listed(admin, slug)[theirs]["cost_usd"] == 2.5

        pg_query(
            "INSERT INTO settings (org_id, key, value) VALUES (%s, 'per_person_views', 'false'::jsonb) "
            "ON CONFLICT (org_id, key) DO UPDATE SET value = EXCLUDED.value",
            (record["id"],),
        )
        assert listed(manager, slug)[teammate].items() >= HIDDEN.items()
        pg_query(
            "UPDATE settings SET value = 'true'::jsonb WHERE org_id = %s AND key = 'per_person_views'",
            (record["id"],),
        )
        shown = listed(manager, slug)
        assert shown[teammate]["cost_usd"] == 2.5
        assert shown[theirs].items() >= HIDDEN.items()
    finally:
        ch_clear(record["id"])
        ch_clear(other_record["id"])


def test_T36F1_attribution_cost_null_for_others(stack, org, pg_query):
    """The attribution endpoint never carries `cost` for a PR whose author the caller may not see."""
    slug, record, repo = make_org(org, pg_query, "c")
    try:
        alice, _ = person(stack, slug, "alice")
        _, bob_id = person(stack, slug, "bob")
        admin, _ = person(stack, slug, "admin", role="admin")
        theirs = seed_pr(pg_query, record, repo, bob_id, 1)
        headers = {"X-Gitai-Org": slug}
        open_window(admin, slug)  # PRV2
        for session, expect_cost in ((alice, False), (admin, True)):
            response = session.get(f"/v1/prs/{theirs}/attribution", headers=headers)
            # no blob is rendered here: 202 pending carries no cost either way; a 200 must follow the rule
            assert response.status_code in (200, 202), response.text
            if response.status_code == 200:
                assert (response.json()["cost"] is not None) == expect_cost
            else:
                assert "cost" not in response.json()
    finally:
        ch_clear(record["id"])

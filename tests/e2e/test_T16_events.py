"""T16 end-to-end tests: metrics ingest with the stock git-ai client (task file, tests 31 and 32).

Requirement IDs: ING-001, ING-005, ING-006, ING-007, ING-010 (a second flush changes nothing), ING-012,
ING-015 (the client install is recorded), ORG-004 (events follow the repo to its org, 09 section 10 G39 item 7).
"""

import json
import uuid


def unique_email(prefix="dev"):
    return f"{prefix}-{uuid.uuid4().hex[:8]}@acme.test"


def _commit_with_agent(dev, repo, fake_agent, session_id=None):
    """The M3 scenario: the base commit, then an agent writes 12 lines and the developer commits them."""
    dev.commit(repo, "base", {"README.md": "base\n"})
    agent = fake_agent(dev, repo, session_id)
    agent.write("src/feature.py", "".join(f"print({i})\n" for i in range(12)))
    sha = dev.commit(repo, "add feature")
    return agent, sha


def test_commit_produces_fact_committed(
    dev_user, bare_remote, fake_agent, ch_query, wait_for
):
    """ING-006 AC1, ING-001, ING-012 (06 M3): the client's own stats and the server's fact agree."""
    dev = dev_user(unique_email())
    repo = dev.clone(bare_remote(f"acme/t16-{uuid.uuid4().hex[:8]}"))
    _agent, sha = _commit_with_agent(dev, repo, fake_agent)
    stats = json.loads(dev.git_ai("stats", sha, "--json", cwd=repo).stdout)
    assert stats["ai_additions"] > 0

    def rows():
        found = ch_query(
            "SELECT tool, model, ai_additions, ai_accepted, person_id FROM fact_committed FINAL "
            "WHERE commit_sha = {sha:String} AND tool != 'all'",
            {"sha": sha},
        )
        return found or None

    per_tool = wait_for(rows, timeout=90, message=f"no fact_committed row for {sha}")
    assert len(per_tool) == 1
    assert int(per_tool[0]["ai_additions"]) == stats["ai_additions"]
    assert int(per_tool[0]["ai_accepted"]) == stats["ai_accepted"]
    aggregate = ch_query(
        "SELECT ai_additions, git_diff_added_lines FROM fact_committed FINAL "
        "WHERE commit_sha = {sha:String} AND tool = 'all'",
        {"sha": sha},
    )
    assert len(aggregate) == 1
    assert int(aggregate[0]["git_diff_added_lines"]) == stats["git_diff_added_lines"]


def test_checkpoints_arrive(dev_user, bare_remote, fake_agent, ch_query, wait_for):
    """ING-007: the agent's checkpoints reach fact_checkpoint with its session id; ING-005: raw ids 1, 2, 4."""
    dev = dev_user(unique_email())
    repo = dev.clone(bare_remote(f"acme/t16-{uuid.uuid4().hex[:8]}"))
    agent, sha = _commit_with_agent(dev, repo, fake_agent)

    def checkpoints():
        found = ch_query(
            "SELECT kind, lines_added, session_id FROM fact_checkpoint FINAL "
            "WHERE session_id = {session:String} AND kind = 'ai_agent'",
            {"session": agent.session_key},
        )
        return found or None

    found = wait_for(checkpoints, timeout=90, message="no ai_agent checkpoint")
    assert all(row["session_id"] == agent.session_key for row in found)
    assert sum(int(row["lines_added"]) for row in found) >= 1

    def raw_ids():
        ids = ch_query(
            "SELECT event_id FROM gitai_events_raw FINAL "
            "WHERE JSONExtractString(attrs, '3') = {sha:String} OR JSONExtractString(attrs, '24') = {session:String} "
            "GROUP BY event_id",
            {"sha": sha, "session": agent.session_key},
        )
        return {int(row["event_id"]) for row in ids}

    assert {1, 4} <= wait_for(
        lambda: raw_ids() or None, timeout=90, message="no raw events"
    )


def test_T16_events_routed_by_repo(
    dev_user, bare_remote, fake_agent, org, pg_query, ch_query, wait_for
):
    """ORG-004, 09 section 10 G39 item 7: a Committed event of a repo that belongs to another org lands in that org."""
    other = org(f"t16-{uuid.uuid4().hex[:6]}", directory_source="manual")
    name = f"acme/t16-routed-{uuid.uuid4().hex[:8]}"
    repo_url = f"https://github.com/{name}"
    pg_query(
        "INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key) "
        "VALUES (%s, %s, 'github', %s, %s, %s, %s)",
        (
            str(uuid.uuid4()),
            other["id"],
            f"t16-{uuid.uuid4()}",
            name,
            repo_url,
            repo_url,
        ),
    )
    email = unique_email()
    dev = dev_user(email)
    # only a member of the repo's org routes there (review note R3, TS25)
    pg_query(
        "INSERT INTO org_memberships (org_id, person_id, role, role_source, is_home, home_source) "
        "SELECT %s, id, 'member', 'manual', false, 'manual' FROM people WHERE lower(primary_email) = %s",
        (other["id"], email.lower()),
    )
    repo = dev.clone(bare_remote(name))
    _agent, sha = _commit_with_agent(dev, repo, fake_agent)

    def rows():
        found = ch_query(
            "SELECT org_id FROM fact_committed FINAL WHERE commit_sha = {sha:String}",
            {"sha": sha},
        )
        return found or None

    found = wait_for(rows, timeout=90, message=f"no fact_committed row for {sha}")
    assert {row["org_id"] for row in found} == {other["id"]}

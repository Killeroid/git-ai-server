"""T17 end-to-end tests: Claude Code transcripts through the stock git-ai client (task file, tests 14 and 15).

Requirement IDs: TRN-001 (the transcript lines arrive with their external_event_id), TRN-003 (the read API),
TRN-004 (a member who is not the owner is refused), ING-011 (an excluded repo keeps metadata only, D25),
PRV-019 (no transcript text for an excluded repo reaches the server).
"""

import json
import uuid
from datetime import timedelta


def unique_email(prefix="dev"):
    return f"{prefix}-{uuid.uuid4().hex[:8]}@acme.test"


def _session_with_agent(dev, repo, fake_agent):
    dev.commit(repo, "base", {"README.md": "base\n"})
    agent = fake_agent(dev, repo)
    agent.write("src/feature.py", "".join(f"print({i})\n" for i in range(12)))
    dev.commit(repo, "add feature")
    return agent


def _wait_for_rows(ch_query, wait_for, session_key, excluded):
    def rows():
        found = ch_query(
            "SELECT event_key, external_event_id, excluded, raw_json, tool, person_id "
            "FROM fact_session_events FINAL WHERE session_id = {s:String} AND excluded = {x:UInt8}",
            {"s": session_key, "x": excluded},
        )
        return found or None

    return wait_for(
        rows, timeout=120, message=f"no fact_session_events rows for {session_key}"
    )


def test_claude_transcript_arrives(
    dev_user, bare_remote, fake_agent, stack, ch_query, wait_for
):
    """TRN-001, TRN-003, TRN-004 (06 M3): the owner reads the transcript the client uploaded; another member cannot."""
    dev = dev_user(unique_email())
    repo = dev.clone(bare_remote(f"acme/t17-{uuid.uuid4().hex[:8]}"))
    agent = _session_with_agent(dev, repo, fake_agent)
    rows = _wait_for_rows(ch_query, wait_for, agent.session_key, 0)
    assert all(row["tool"] == "claude" for row in rows)
    assert all(row["person_id"] == dev.session.person_id for row in rows)

    def transcript():
        response = dev.session.get(f"/v1/sessions/{agent.session_key}/transcript")
        if response.status_code != 200:
            return None
        body = response.json()
        return body if body["events"] else None

    body = wait_for(
        transcript, timeout=60, message="the owner cannot read the transcript"
    )
    assert body["session_key"] == agent.session_key
    assert body["agent"] == "claude"
    assert body["owner_person_id"] == dev.session.person_id
    assert len(body["events"]) >= 1
    assert all(event["external_event_id"] for event in body["events"])
    assert any(event["raw_json"] is not None for event in body["events"])
    assert {event["kind"] for event in body["events"]} & {"user", "assistant"}

    other = stack.session(unique_email("other"))
    refused = other.get(f"/v1/sessions/{agent.session_key}/transcript")
    assert refused.status_code == 403
    assert refused.json()["error"]["code"] == "forbidden"


def test_excluded_repo_metadata_only(
    dev_user, bare_remote, fake_agent, pg_query, ch_query, wait_for, clock
):
    """ING-011 AC1, D25, PRV-019: a repo on the exclusion list keeps session metadata and loses its prompt text."""
    name = f"acme/t17-excl-{uuid.uuid4().hex[:8]}"
    pattern = f"https://github.com/{name}"
    org_id = pg_query("SELECT id FROM orgs WHERE is_default")[0]["id"]
    pg_query(
        "INSERT INTO settings (org_id, key, value) VALUES (%s, 'prompt_exclusion_patterns', %s::jsonb) "
        "ON CONFLICT (org_id, key) DO UPDATE SET value = EXCLUDED.value",
        (org_id, json.dumps({"add": [pattern], "remove": []})),
    )
    try:
        # the matcher caches the list for 60 s of server time: move the test clock past it
        clock.advance(timedelta(seconds=61))
        dev = dev_user(unique_email())
        repo = dev.clone(bare_remote(name))
        agent = _session_with_agent(dev, repo, fake_agent)
        rows = _wait_for_rows(ch_query, wait_for, agent.session_key, 1)
        assert all(row["raw_json"] == "" for row in rows)
        assert all(row["external_event_id"] for row in rows)
        assert all(row["tool"] == "claude" for row in rows)
        assert not ch_query(
            "SELECT 1 FROM fact_session_events FINAL WHERE session_id = {s:String} AND excluded = 0",
            {"s": agent.session_key},
        )
        body = dev.session.get(f"/v1/sessions/{agent.session_key}/transcript").json()
        assert body["events"]
        assert all(
            event["raw_json"] is None and event["kind"] == "excluded"
            for event in body["events"]
        )
    finally:
        pg_query(
            "DELETE FROM settings WHERE org_id = %s AND key = 'prompt_exclusion_patterns'",
            (org_id,),
        )

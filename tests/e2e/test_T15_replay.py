"""T15 end-to-end tests: durable ingest replay from raw/ (task file, test 8).

Requirement IDs: ING-012 (the batch is archived), ING-013 and ADM-011 (replay re-ingests it, changing nothing),
IDN-033 / ING-013 AC3 (a member is refused).
"""

import json
import uuid
from datetime import UTC, datetime, timedelta


def unique_email(prefix="dev"):
    return f"{prefix}-{uuid.uuid4().hex[:8]}@acme.test"


def _replay_range():
    """Yesterday 00:00Z to a minute from now: well inside the 7-day limit, covers every batch of this run."""
    now = datetime.now(UTC)
    start = (now - timedelta(days=1)).replace(hour=0, minute=0, second=0, microsecond=0)
    stop = now + timedelta(minutes=1)
    return {
        "from": start.strftime("%Y-%m-%dT%H:%M:%SZ"),
        "to": stop.strftime("%Y-%m-%dT%H:%M:%SZ"),
    }


def test_replay_endpoint(stack, dev_user, bare_remote, fake_agent, ch_query, wait_for):
    """ING-013, ADM-011: an AI-assisted commit uploads a metrics batch; replaying it changes no count."""
    dev = dev_user(unique_email())
    repo = dev.clone(bare_remote(f"acme/t15-{uuid.uuid4().hex[:8]}"))
    dev.commit(repo, "base", {"README.md": "base\n"})
    agent = fake_agent(dev, repo)
    agent.write("src/feature.py", "".join(f"print({i})\n" for i in range(12)))
    sha = dev.commit(repo, "add feature")
    stats = json.loads(dev.git_ai("stats", sha, "--json", cwd=repo).stdout)
    assert stats["ai_additions"] > 0

    def committed():
        found = ch_query(
            "SELECT count() AS n FROM fact_committed FINAL WHERE commit_sha = {sha:String}",
            {"sha": sha},
        )
        return int(found[0]["n"]) or None

    wait_for(committed, timeout=90, message=f"no fact_committed row for {sha}")
    total = "SELECT count() AS n FROM fact_committed FINAL"
    raw_total = "SELECT count() AS n FROM gitai_events_raw FINAL"
    before = (int(ch_query(total)[0]["n"]), int(ch_query(raw_total)[0]["n"]))

    first = stack.admin.post(
        "/v1/admin/raw/replay", json={"kind": "metrics", **_replay_range()}
    )
    assert first.status_code == 200, first.text
    report = first.json()
    assert report["batches"] >= 1
    assert report["failed_batches"] == []
    second = stack.admin.post(
        "/v1/admin/raw/replay", json={"kind": "metrics", **_replay_range()}
    )
    assert second.status_code == 200, second.text
    assert second.json()["failed_batches"] == []

    after = (int(ch_query(total)[0]["n"]), int(ch_query(raw_total)[0]["n"]))
    assert after == before


def test_replay_refuses_a_member(stack):
    """ING-013 AC3: a member session gets 403, not a replay."""
    member = stack.session(unique_email("member"))
    response = member.post(
        "/v1/admin/raw/replay", json={"kind": "metrics", **_replay_range()}
    )
    assert response.status_code == 403

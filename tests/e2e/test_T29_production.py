"""T29 e2e: production marking through the full stack (webhooks, mirror, landed scan, attribution facts).

Implements PRD-001, PRD-002, PRD-003, PRD-009, PRD-010. The stack is shared with other tests and runs: every test
makes its own remote, history and deployment ids and reads only its own commits and deployments. A deployment
webhook (`deployment` then `deployment_status`) creates the `deployments` row and queues `production_mark` itself when
the status is a success of a production environment; for the cases where T25 queues nothing (a failed status, staging)
the test queues the job by hand, so "nothing is marked" is proved by a finished job and not by waiting.
"""

import os
import time
from datetime import UTC, datetime
from uuid import uuid4

WORKER_UID = 10001


def times():
    """Two status times, first before second, unique to one test: commits are matched to a deployment by its
    time, and the shared alpha repo holds other tests' commits."""
    seed = int(uuid4().hex[:8], 16)
    day = 1 + seed % 13
    minute = (seed // 13) % 59
    return (
        f"2026-12-{day:02d}T10:{minute:02d}:00Z",
        f"2026-12-{day + 10:02d}T10:{minute:02d}:00Z",
    )


def _lines(n, prefix="line"):
    return "".join(f"{prefix} {i + 1}\n" for i in range(n))


def _when(text):
    return datetime.fromisoformat(text).astimezone(UTC)


def hand_to_worker(path):
    """chown a remote to the worker's uid (the worker's git refuses a root-owned `file://` remote, T23 hand-off)."""
    os.chown(path, WORKER_UID, WORKER_UID)
    for root, dirs, files in os.walk(path):
        for name in dirs + files:
            os.chown(os.path.join(root, name), WORKER_UID, WORKER_UID)


def alpha_id(github_webhook, pg_query, wait_for):
    def active():
        rows = pg_query(
            "SELECT id::text AS id, org_id::text AS org_id FROM repos "
            "WHERE provider = 'github' AND external_id = '1001' AND active"
        )
        return rows[0] if rows else None

    if active() is None:
        assert github_webhook("installation", "created.json").status_code in (200, 202)
    return wait_for(active, timeout=60, message="alpha installed")


def land(github_webhook, remote, after):
    hand_to_worker(remote.path)
    response = github_webhook(
        "push",
        "alpha_main.json",
        patch={
            "before": "0" * 40,
            "after": after,
            "forced": False,
            "commits": [],
            "head_commit": {"id": after},
        },
        delivery_id=f"t29-{uuid4().hex}",
    )
    assert response.status_code == 202, response.text


def history(
    dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
):
    """Alpha with three landed commits C1, C2, C3 on main; C1 has a git-ai note with 12 AI lines (facts waited for)."""
    remote = bare_remote("acme/alpha")
    alice = dev_user(f"alice-{uuid4().hex[:8]}@acme.test")
    repo = alice.clone(remote)
    agent = fake_agent(alice, repo)
    agent.write("src/ai.py", _lines(12, "ai"))
    c1 = alice.commit(repo, "c1")
    # TS20: without known_human evidence the pinned git-ai credits lines written within about 3 s of an agent call to
    # the AI session, so C2 and C3 are human edits made through the editor hook, after a real pause
    time.sleep(1.3)
    alice.human_edit(repo, "b.txt", _lines(3, "b"))
    c2 = alice.commit(repo, "c2")
    alice.human_edit(repo, "c.txt", _lines(3, "c"))
    c3 = alice.commit(repo, "c3")
    alice.push(repo)
    for sha in (c1, c2, c3):
        alice.wait_note_server(sha)
    alpha = alpha_id(github_webhook, pg_query, wait_for)
    land(github_webhook, remote, c3)

    def ready():
        rows = pg_query(
            "SELECT count(*) AS n FROM repo_commits WHERE repo_id = %s AND landed AND commit_sha = ANY(%s)",
            (alpha["id"], [c1, c2, c3]),
        )
        facts = ch_query(
            "SELECT sum(lines) AS lines FROM fact_landed_attribution FINAL "
            "WHERE repo_id = {repo:UUID} AND commit_sha = {sha:String} AND origin_kind = 'ai'",
            {"repo": alpha["id"], "sha": c1},
        )
        lines = int(facts[0]["lines"]) if facts else 0
        covered = ch_query(
            "SELECT uniqExact(commit_sha) AS n FROM fact_landed_attribution FINAL "
            "WHERE repo_id = {repo:UUID} AND commit_sha IN {shas:Array(String)}",
            {
                "repo": alpha["id"],
                "shas": "[" + ",".join(f"'{sha}'" for sha in (c1, c2, c3)) + "]",
            },
        )
        return rows[0]["n"] == 3 and lines == 12 and int(covered[0]["n"]) == 3

    wait_for(
        ready, timeout=120, message="C1 to C3 landed with facts and C1 has 12 AI lines"
    )
    return alpha, c1, c2, c3


def deploy(
    github_webhook,
    pg_query,
    wait_for,
    sha,
    when,
    state="success",
    environment="production",
):
    """Post a `deployment` event and a `deployment_status` with fresh ids; returns the `deployments.id`."""
    external = 9_300_000 + int(uuid4().hex[:8], 16) % 1_000_000
    run = uuid4().hex[:8]
    deployment = {
        "id": external,
        "sha": sha,
        "environment": environment,
        "original_environment": environment,
        "created_at": when,
    }
    response = github_webhook(
        "deployment",
        "t29_prod_c2.json",
        patch={"deployment": deployment},
        delivery_id=f"t29-{run}-deployment",
    )
    assert response.status_code == 202, response.text
    fixture = "t29_success.json" if state == "success" else "t29_failure.json"
    response = github_webhook(
        "deployment_status",
        fixture,
        patch={
            "deployment": deployment,
            "deployment_status": {
                "id": external + 5_000_000,
                "state": state,
                "environment": environment,
                "created_at": when,
                "updated_at": when,
            },
        },
        delivery_id=f"t29-{run}-status",
    )
    assert response.status_code == 202, response.text
    return wait_for(
        lambda: (
            (
                rows := pg_query(
                    "SELECT id::text AS id FROM deployments WHERE external_id = %s AND status = %s",
                    (str(external), state),
                )
            )
            and rows[0]["id"]
        ),
        timeout=60,
        message="the deployment status was stored",
    )


def mark_job(pg_query, deployment_id):
    return pg_query(
        "SELECT status FROM jobs WHERE kind = 'production_mark' AND dedupe_key = %s",
        (f"prod:{deployment_id}",),
    )


def enqueue_mark(pg_query, alpha, deployment_id):
    """Queue `production_mark` the way T25 does (dedupe `prod:{deployment_id}`), for cases T25 does not queue."""
    pg_query(
        "INSERT INTO jobs (id, org_id, kind, dedupe_key, payload, status, run_after) "
        "VALUES (gen_random_uuid(), %s, 'production_mark', %s, "
        "jsonb_build_object('repo_id', %s::text, 'deployment_id', %s::text), 'queued', now()) "
        "ON CONFLICT DO NOTHING",
        (alpha["org_id"], f"prod:{deployment_id}", alpha["id"], deployment_id),
    )


def wait_mark_done(pg_query, wait_for, deployment_id):
    def done():
        rows = mark_job(pg_query, deployment_id)
        return bool(rows) and all(r["status"] == "done" for r in rows)

    wait_for(done, timeout=120, message="production_mark finished")
    assert [r["status"] for r in mark_job(pg_query, deployment_id)] == ["done"]


def marks(pg_query, alpha, shas):
    rows = pg_query(
        "SELECT commit_sha, in_production_at FROM repo_commits WHERE repo_id = %s AND commit_sha = ANY(%s)",
        (alpha["id"], list(shas)),
    )
    return {r["commit_sha"]: r["in_production_at"] for r in rows}


def counts(pg_query, deployment_id):
    row = pg_query(
        "SELECT commits_released, ai_lines_released FROM deployments WHERE id = %s",
        (deployment_id,),
    )[0]
    return row["commits_released"], row["ai_lines_released"]


def test_T29_first_deploy_marks_all(
    dev_user,
    fake_agent,
    bare_remote,
    github_webhook,
    pg_query,
    ch_query,
    wait_for,
):
    """PRD-009, PRD-010: the first production deployment of C2 marks C1 and C2 with the status time, not C3."""
    alpha, c1, c2, c3 = history(
        dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
    )
    first, _ = times()
    deployment = deploy(github_webhook, pg_query, wait_for, c2, first)
    wait_mark_done(pg_query, wait_for, deployment)
    got = marks(pg_query, alpha, [c1, c2, c3])
    assert got[c1] == _when(first) and got[c2] == _when(first)
    assert got[c3] is None
    assert counts(pg_query, deployment) == (2, 12)


def test_T29_second_deploy_incremental(
    dev_user,
    fake_agent,
    bare_remote,
    github_webhook,
    pg_query,
    ch_query,
    wait_for,
):
    """PRD-009: deploying C3 after C2 marks only C3; C1 and C2 keep the first deployment's time."""
    alpha, c1, c2, c3 = history(
        dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
    )
    first, second = times()
    d1 = deploy(github_webhook, pg_query, wait_for, c2, first)
    wait_mark_done(pg_query, wait_for, d1)
    d2 = deploy(github_webhook, pg_query, wait_for, c3, second)
    wait_mark_done(pg_query, wait_for, d2)
    got = marks(pg_query, alpha, [c1, c2, c3])
    assert got[c1] == _when(first) and got[c2] == _when(first)
    assert got[c3] == _when(second)
    assert counts(pg_query, d2) == (1, 0)
    assert counts(pg_query, d1) == (2, 12)


def test_T29_staging_ignored(
    dev_user,
    fake_agent,
    bare_remote,
    github_webhook,
    pg_query,
    ch_query,
    wait_for,
):
    """PRD-003: a successful staging deployment marks nothing, even when the job is queued."""
    alpha, c1, c2, c3 = history(
        dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
    )
    first, _ = times()
    deployment = deploy(
        github_webhook, pg_query, wait_for, c2, first, environment="staging"
    )
    assert mark_job(pg_query, deployment) == []
    enqueue_mark(pg_query, alpha, deployment)
    wait_mark_done(pg_query, wait_for, deployment)
    assert set(marks(pg_query, alpha, [c1, c2, c3]).values()) == {None}
    assert counts(pg_query, deployment) == (None, None)


def test_T29_failure_ignored(
    dev_user,
    fake_agent,
    bare_remote,
    github_webhook,
    pg_query,
    ch_query,
    wait_for,
):
    """PRD-009: a failed production status marks nothing, even when the job is queued."""
    alpha, c1, c2, c3 = history(
        dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
    )
    first, _ = times()
    deployment = deploy(github_webhook, pg_query, wait_for, c2, first, state="failure")
    assert mark_job(pg_query, deployment) == []
    enqueue_mark(pg_query, alpha, deployment)
    wait_mark_done(pg_query, wait_for, deployment)
    assert set(marks(pg_query, alpha, [c1, c2, c3]).values()) == {None}
    assert counts(pg_query, deployment) == (None, None)


def test_T29_provider_not_active(
    dev_user,
    fake_agent,
    bare_remote,
    github_webhook,
    pg_query,
    ch_query,
    wait_for,
):
    """PRD-001, PRD-002: with another provider configured for the repo, a GitHub production deployment is recorded but
    marks nothing."""
    alpha, c1, c2, c3 = history(
        dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
    )
    first, _ = times()
    pg_query(
        "INSERT INTO repo_production_config (id, org_id, repo_id, provider) "
        "VALUES (gen_random_uuid(), %s, %s, 'release_tag')",
        (alpha["org_id"], alpha["id"]),
    )
    try:
        deployment = deploy(github_webhook, pg_query, wait_for, c2, first)
        wait_mark_done(pg_query, wait_for, deployment)
        assert set(marks(pg_query, alpha, [c1, c2, c3]).values()) == {None}
        assert counts(pg_query, deployment) == (None, None)
    finally:
        pg_query(
            "DELETE FROM repo_production_config WHERE repo_id = %s", (alpha["id"],)
        )


def test_T29_idempotent(
    dev_user,
    fake_agent,
    bare_remote,
    github_webhook,
    pg_query,
    ch_query,
    wait_for,
):
    """PRD-009: running the job again leaves every mark and both counts unchanged."""
    alpha, c1, c2, c3 = history(
        dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
    )
    first, _ = times()
    deployment = deploy(github_webhook, pg_query, wait_for, c2, first)
    wait_mark_done(pg_query, wait_for, deployment)
    before = (marks(pg_query, alpha, [c1, c2, c3]), counts(pg_query, deployment))
    enqueue_mark(pg_query, alpha, deployment)
    wait_for(
        lambda: (
            [r["status"] for r in mark_job(pg_query, deployment)].count("done") == 2
        ),
        timeout=120,
        message="the second run finished",
    )
    assert (
        marks(pg_query, alpha, [c1, c2, c3]),
        counts(pg_query, deployment),
    ) == before
    assert before[1] == (2, 12)

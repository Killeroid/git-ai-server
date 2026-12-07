"""T22 e2e: GitHub webhooks through the full stack (GH-004, GH-005, GH-007, GH-009).

Uses T09's harness (09 section 8.2): `github_webhook(event, payload_file, patch=None, delivery_id=None)` signs the
fixture `/fixtures/github/<event>/<payload_file>` and posts it to `/hooks/github`; `pg_query(sql)` returns dict rows.
"""

from pathlib import Path
from uuid import uuid4

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "github"


def test_T22_install_and_dispatch(github_webhook, pg_query, wait_for):
    """GH-009, GH-007: installation.created gives 3 repos, a pull_request delivery queues a pr_upsert job."""
    delivery = f"t22-dispatch-{uuid4().hex[:8]}"
    assert github_webhook("installation", "created.json").status_code == 202
    assert (
        github_webhook("pull_request", "opened.json", delivery_id=delivery).status_code
        == 202
    )

    # the stack is shared with other tests and runs: look only at the installation's repos and this delivery's job
    repos = pg_query(
        "SELECT count(*) AS n FROM repos WHERE provider = 'github' AND external_id IN ('1001', '1002', '1003')"
    )
    assert repos[0]["n"] == 3
    # the job may already have failed with "not implemented" until T25 is merged: assert only that it exists
    wait_for(
        lambda: (
            pg_query(
                "SELECT count(*) AS n FROM jobs WHERE kind = 'pr_upsert' AND payload->>'delivery_id' = %s",
                (delivery,),
            )[0]["n"]
            == 1
        ),
        message="a pr_upsert job exists",
    )


def test_T22_replay_is_idempotent(github_webhook, pg_query):
    """GH-005: every fixture replayed twice leaves the delivery and job counts of the first replay."""
    fixtures = sorted(
        p.relative_to(FIXTURES).as_posix() for p in FIXTURES.glob("*/*.json")
    )
    assert fixtures, "no fixtures found"
    run = uuid4().hex[:8]
    deliveries = {name: f"t22-replay-{run}-{i}" for i, name in enumerate(fixtures)}

    def replay():
        for name in fixtures:
            event, payload_file = name.split("/", 1)
            response = github_webhook(event, payload_file, delivery_id=deliveries[name])
            assert response.status_code in (200, 202), name

    def counts():
        return (
            pg_query(
                "SELECT count(*) AS n FROM webhook_deliveries WHERE delivery_id LIKE %s",
                (f"t22-replay-{run}-%",),
            )[0]["n"],
            pg_query(
                "SELECT count(*) AS n FROM jobs WHERE dedupe_key LIKE %s",
                (f"delivery:t22-replay-{run}-%",),
            )[0]["n"],
        )

    replay()
    first = counts()
    replay()
    assert counts() == first
    assert first[0] == len(fixtures)

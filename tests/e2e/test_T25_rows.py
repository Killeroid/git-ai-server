"""T25 e2e: GitHub deliveries become rows and follow-up jobs through the full stack.

Implements REC-001, GH-015 to GH-019, GH-022 to GH-024, ATT-024, FUN-001. The stack is shared with other tests and
runs, so each test uses its own PR number, review and comment ids and delivery ids, and reads only those. Commits of a
pull request come from mock-github (`tests/mock-github/routes/t25_pr_commits.json`, or a runtime route).
"""

import hashlib
from pathlib import Path
from uuid import uuid4

FIXTURES = Path(__file__).resolve().parents[1] / "fixtures" / "github"
SIX = (
    "push_record",
    "pr_upsert",
    "review_upsert",
    "review_comment_upsert",
    "check_upsert",
    "deployment_upsert",
)
KIND_FOR_EVENT = {
    "push": "push_record",
    "pull_request": "pr_upsert",
    "pull_request_review": "review_upsert",
    "pull_request_review_comment": "review_comment_upsert",
    "pull_request_review_thread": "review_comment_upsert",
    "check_suite": "check_upsert",
    "check_run": "check_upsert",
    "workflow_run": "check_upsert",
    "deployment": "deployment_upsert",
    "deployment_status": "deployment_upsert",
}
TABLES = (
    "repos",
    "pull_requests",
    "pr_commits",
    "pr_events",
    "pushes",
    "push_commits",
    "repo_commits",
    "pr_reviews",
    "pr_review_comments",
    "pr_review_threads",
    "check_runs",
    "deployments",
    "deployment_statuses",
)


def sha(run, name):
    return hashlib.sha1(f"t25-{run}-{name}".encode()).hexdigest()


def commit(run, name, parent=None):
    return {
        "sha": sha(run, name),
        "commit": {
            "author": {"email": "alice@acme.example", "date": "2026-11-19T09:00:00Z"},
            "committer": {
                "email": "alice@acme.example",
                "date": "2026-11-19T09:00:00Z",
            },
            "message": f"Commit {name}",
        },
        "parents": [{"sha": sha(run, parent)}] if parent else [],
    }


def pr_patch(run, number, head, updated_at, **extra):
    pull_request = {
        "number": number,
        "id": 5_000_000 + number,
        "head": {"sha": sha(run, head)},
        "base": {"sha": sha(run, "base")},
        "updated_at": updated_at,
        **extra,
    }
    return {"number": number, "pull_request": pull_request}


def jobs_open(pg_query, run):
    """Jobs of this run's deliveries that are not done yet."""
    return pg_query(
        "SELECT count(*) AS n FROM jobs WHERE dedupe_key LIKE %s AND status <> 'done'",
        (f"delivery:t25-{run}-%",),
    )[0]["n"]


def test_T25_pr_lifecycle(github_webhook, mock_github, pg_query, wait_for):
    """Push a branch, open a PR, push again, review, comment, merge: rows and jobs (REC-001, GH-015 to GH-020)."""
    run = uuid4().hex[:8]
    number = 100_000 + int(run, 16) % 800_000
    review_id = 7_000_000 + number
    comment_id = 6_000_000 + number
    delivery = lambda name: f"t25-{run}-{name}"
    mock_github.add_route(
        "GET",
        f"/repos/acme/alpha/pulls/{number}/commits",
        [commit(run, "c1"), commit(run, "c2", "c1")],
    )

    def post(event, payload_file, name, patch):
        response = github_webhook(
            event, payload_file, patch=patch, delivery_id=delivery(name)
        )
        assert response.status_code == 202, (name, response.text)

    ref = f"refs/heads/t25-{run}"
    feature_commits = [
        {
            "id": sha(run, "c1"),
            "distinct": True,
            "message": "Commit c1",
            "timestamp": "2026-11-19T09:00:00Z",
            "author": {"email": "Alice@Acme.example"},
            "committer": {"email": "alice@acme.example"},
        }
    ]
    post(
        "push",
        "alpha_feature.json",
        "push-feature",
        {
            "ref": ref,
            "after": sha(run, "c1"),
            "commits": feature_commits,
            "head_commit": feature_commits[0],
        },
    )
    post(
        "pull_request",
        "opened.json",
        "opened",
        pr_patch(run, number, "c2", "2026-11-20T10:00:00Z"),
    )
    post(
        "pull_request",
        "synchronize.json",
        "synchronize",
        {
            **pr_patch(run, number, "c3", "2026-11-20T10:05:00Z"),
            "before": sha(run, "c2"),
            "after": sha(run, "c3"),
        },
    )
    post(
        "pull_request_review",
        "approved.json",
        "review",
        {
            "review": {
                "id": review_id,
                "commit_id": sha(run, "c3"),
                "submitted_at": "2026-11-20T10:10:00Z",
            },
            **pr_patch(run, number, "c3", "2026-11-20T10:10:00Z"),
        },
    )
    post(
        "pull_request_review_comment",
        "created.json",
        "comment",
        {
            "comment": {
                "id": comment_id,
                "pull_request_review_id": review_id,
                "commit_id": sha(run, "c3"),
                "original_commit_id": sha(run, "c3"),
            },
            **pr_patch(run, number, "c3", "2026-11-20T10:10:00Z"),
        },
    )
    post(
        "pull_request",
        "closed_merged_alpha.json",
        "merged",
        pr_patch(
            run,
            number,
            "c3",
            "2026-11-20T10:20:00Z",
            closed_at="2026-11-20T10:20:00Z",
            merged_at="2026-11-20T10:20:00Z",
            merge_commit_sha=sha(run, "merge"),
        ),
    )
    post(
        "push",
        "alpha_main.json",
        "push-main",
        {"before": sha(run, "base"), "after": sha(run, "merge"), "commits": []},
    )

    wait_for(
        lambda: jobs_open(pg_query, run) == 0,
        timeout=90,
        message="every T25 job of the run is done",
    )

    prs = pg_query(
        "SELECT id, state, head_sha, merge_method, first_review_at, approved_at, first_commit_at "
        "FROM pull_requests WHERE number = %s AND org_id IN (SELECT org_id FROM repos WHERE external_id = '1001')",
        (number,),
    )
    assert len(prs) == 1
    pr = prs[0]
    assert pr["state"] == "merged" and pr["merge_method"] is None
    assert pr["head_sha"] == sha(run, "c3")
    assert pr["first_review_at"] is not None and pr["approved_at"] is not None
    pr_id = pr["id"]

    actions = {
        row["action"]
        for row in pg_query("SELECT action FROM pr_events WHERE pr_id = %s", (pr_id,))
    }
    assert actions == {"opened", "synchronize", "closed"}
    assert (
        pg_query("SELECT count(*) AS n FROM pr_commits WHERE pr_id = %s", (pr_id,))[0][
            "n"
        ]
        == 2
    )
    assert pg_query(
        "SELECT state FROM pr_reviews WHERE github_review_id = %s", (review_id,)
    ) == [{"state": "approved"}]
    assert pg_query(
        "SELECT body FROM pr_review_comments WHERE github_comment_id = %s",
        (comment_id,),
    ) == [{"body": "Why not a constant?"}]

    # the feature-branch push: a pushes row, and (ATT-024) its commit recorded before landing
    pushes = pg_query(
        "SELECT ref, forced FROM pushes WHERE delivery_id = %s",
        (delivery("push-feature"),),
    )
    assert pushes == [{"ref": ref, "forced": False}]
    assert pg_query(
        "SELECT landed FROM repo_commits WHERE commit_sha = %s", (sha(run, "c1"),)
    ) == [{"landed": False}]

    def job(kind, key):
        return pg_query(
            "SELECT payload FROM jobs WHERE kind = %s AND dedupe_key = %s", (kind, key)
        )

    assert job("pr_snapshot", f"snap:{pr_id}:{sha(run, 'c2')}")
    assert job("reconcile_sync", f"rsync:{pr_id}:{sha(run, 'c3')}")
    assert job("reconcile_merge", f"rmerge:{pr_id}")
    assert job("comment_attribution", f"cattr:{comment_id}")
    landed = pg_query(
        "SELECT payload FROM jobs WHERE kind = 'landed_scan' AND dedupe_key LIKE %s",
        (f"landed:%:{sha(run, 'merge')}",),
    )
    assert len(landed) == 1 and landed[0]["payload"]["after_sha"] == sha(run, "merge")
    assert (
        pg_query(
            "SELECT count(*) AS n FROM jobs WHERE kind = 'comment_attribution' AND dedupe_key = %s",
            (f"cattr:{comment_id}",),
        )[0]["n"]
        == 1
    )


def test_T25_deployment_and_checks(github_webhook, pg_query, wait_for):
    """GH-022, GH-023: a failed check run, a rerun and a production deployment success queue production_mark."""
    run = uuid4().hex[:8]
    head = sha(run, "head")
    deployment_id = 9_100_000 + int(run, 16) % 800_000
    check_id = 8_100_000 + deployment_id
    suite_id = 8_000_000 + deployment_id

    def post(event, payload_file, name, patch):
        response = github_webhook(
            event, payload_file, patch=patch, delivery_id=f"t25-{run}-{name}"
        )
        assert response.status_code == 202, (name, response.text)

    post(
        "check_run",
        "completed_failure.json",
        "check",
        {
            "check_run": {
                "id": check_id,
                "head_sha": head,
                "check_suite": {"id": suite_id, "head_sha": head},
            }
        },
    )
    post(
        "workflow_run",
        "completed_attempt2_suite.json",
        "workflow",
        {
            "workflow_run": {
                "id": check_id + 1,
                "head_sha": head,
                "check_suite_id": suite_id,
            }
        },
    )
    deployment = {"id": deployment_id, "sha": head}
    post(
        "deployment_status",
        "success_production.json",
        "status",
        {"deployment": deployment, "deployment_status": {"id": deployment_id + 1}},
    )
    wait_for(
        lambda: jobs_open(pg_query, run) == 0,
        timeout=90,
        message="every T25 job of the run is done",
    )

    check = pg_query(
        "SELECT status, conclusion, run_attempt FROM check_runs WHERE github_check_run_id = %s",
        (check_id,),
    )
    # the workflow run may be processed before its check run: the check run keeps what the check_run event said
    assert check[0]["status"] == "completed" and check[0]["conclusion"] == "failure"
    deployments = pg_query(
        "SELECT id, is_production, status, succeeded_at FROM deployments WHERE external_id = %s",
        (str(deployment_id),),
    )
    assert len(deployments) == 1
    assert (
        deployments[0]["is_production"] is True
        and deployments[0]["status"] == "success"
    )
    assert deployments[0]["succeeded_at"] is not None
    assert (
        pg_query(
            "SELECT count(*) AS n FROM jobs WHERE kind = 'production_mark' AND dedupe_key = %s",
            (f"prod:{deployments[0]['id']}",),
        )[0]["n"]
        == 1
    )


def test_T25_fixture_replay_is_idempotent(github_webhook, pg_query, wait_for):
    """GH-005, GH-024: every T25 job of the replayed fixtures finishes, and the second replay changes no row.

    (A redelivery repeats the delivery id, which the webhook route drops; handler-level idempotency is proved by the
    integration test that runs every handler twice on one stored delivery.)"""
    fixtures = sorted(
        (path.parent.name, path.name)
        for path in FIXTURES.glob("*/*.json")
        if path.parent.name in KIND_FOR_EVENT
    )
    run = uuid4().hex[:8]

    def replay():
        for event, file in fixtures:
            response = github_webhook(
                event, file, delivery_id=f"t25-{run}-{event}-{file}"
            )
            assert response.status_code in (200, 202), (event, file)

    def idle():
        return (
            pg_query(
                "SELECT count(*) AS n FROM jobs WHERE kind = ANY(%s) AND status IN ('queued', 'running')",
                (list(SIX),),
            )[0]["n"]
            == 0
        )

    def digest():
        parts = {}
        for table in TABLES:
            parts[table] = pg_query(
                f"SELECT md5(coalesce(string_agg((to_jsonb(t) - 'updated_at')::text, '|' "
                f"ORDER BY (to_jsonb(t) - 'updated_at')::text), '')) AS h FROM {table} t"
            )[0]["h"]
        return parts

    replay()
    wait_for(idle, timeout=120, message="the first replay is processed")
    assert (
        pg_query(
            "SELECT count(*) AS n FROM jobs WHERE dedupe_key LIKE %s AND status <> 'done'",
            (f"delivery:t25-{run}-%",),
        )[0]["n"]
        == 0
    )
    first = digest()
    replay()
    wait_for(idle, timeout=120, message="the second replay is processed")
    assert digest() == first

"""T26 e2e: the GitHub backfill writes the same rows as live webhooks (GH-024, GH-025, GH-026, GH-027, MET-046).

The stack is shared with other tests and runs, so the test uses its own PR numbers, review, comment, check and
deployment ids and reads only those; `since` is unique per run so the backfill gets its own progress row. mock-github
answers the backfill from runtime routes built from the very payloads the webhooks carried (`routes/t26_empty_history.json`
gives every other repo an empty history).
"""

import hashlib
import json
import os
import subprocess
import tempfile
from datetime import UTC, datetime, timedelta
from uuid import uuid4

from lib.github import deep_merge, load_payload

WORKER_UID = 10001  # the `gitai` user of the worker image
ALPHA = "1001"
GIT_ENV = {
    **os.environ,
    "GIT_AUTHOR_NAME": "T26 Test",
    "GIT_AUTHOR_EMAIL": "t26@example.test",
    "GIT_COMMITTER_NAME": "T26 Test",
    "GIT_COMMITTER_EMAIL": "t26@example.test",
    "GIT_CONFIG_GLOBAL": "/dev/null",
}


def sha(run, name):
    return hashlib.sha1(f"t26-{run}-{name}".encode()).hexdigest()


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


# the rows that must be equal, without ids and without our own created_at and updated_at
DUMPS = {
    "pull_requests": (
        "SELECT number, external_id, author_github_user_id, title, base_ref, head_ref, base_sha, head_sha, state, "
        "merge_commit_sha, draft, additions, deletions, changed_files, labels, head_repo_full_name, "
        "first_commit_at, ready_for_review_at, first_review_at, approved_at, opened_at, closed_at, merged_at, "
        "gh_updated_at FROM pull_requests WHERE repo_id = %(repo)s AND number = ANY(%(numbers)s) ORDER BY number"
    ),
    "pr_commits": (
        "SELECT p.number, c.commit_sha, c.position FROM pr_commits c JOIN pull_requests p ON p.id = c.pr_id "
        "WHERE p.repo_id = %(repo)s AND p.number = ANY(%(numbers)s) ORDER BY p.number, c.position"
    ),
    "pr_reviews": (
        "SELECT p.number, r.github_review_id, r.reviewer_github_user_id, r.state, r.commit_id, r.body, "
        "r.submitted_at, r.dismissed_at FROM pr_reviews r JOIN pull_requests p ON p.id = r.pr_id "
        "WHERE p.repo_id = %(repo)s AND p.number = ANY(%(numbers)s) ORDER BY r.github_review_id"
    ),
    "pr_review_comments": (
        "SELECT p.number, c.github_comment_id, c.review_id, c.thread_id, c.author_github_user_id, c.path, "
        "c.commit_id, c.original_commit_id, c.line, c.original_line, c.side, c.in_reply_to, c.body, "
        "c.github_created_at, c.github_updated_at FROM pr_review_comments c JOIN pull_requests p ON p.id = c.pr_id "
        "WHERE p.repo_id = %(repo)s AND p.number = ANY(%(numbers)s) ORDER BY c.github_comment_id"
    ),
    # resolved_at is not in GraphQL, so it is left out of the comparison
    "pr_review_threads": (
        "SELECT p.number, t.github_thread_id, t.path, t.line, t.side, t.resolved, t.resolved_by_github_user_id "
        "FROM pr_review_threads t JOIN pull_requests p ON p.id = t.pr_id "
        "WHERE p.repo_id = %(repo)s AND p.number = ANY(%(numbers)s) ORDER BY t.github_thread_id"
    ),
    "pr_events": (
        "SELECT p.number, e.action, e.occurred_at FROM pr_events e JOIN pull_requests p ON p.id = e.pr_id "
        "WHERE p.repo_id = %(repo)s AND p.number = ANY(%(numbers)s) AND e.action <> 'synchronize' "
        "ORDER BY p.number, e.occurred_at, e.action"
    ),
    "check_runs": (
        "SELECT github_check_run_id, head_sha, name, app_slug, status, conclusion, started_at, completed_at, "
        "check_suite_id FROM check_runs WHERE repo_id = %(repo)s AND github_check_run_id = ANY(%(checks)s) "
        "ORDER BY github_check_run_id"
    ),
    "deployments": (
        "SELECT external_id, provider, sha, ref, environment, is_production, actor_github_user_id, status, "
        "created_at, succeeded_at FROM deployments WHERE repo_id = %(repo)s AND external_id = ANY(%(deployments)s) "
        "ORDER BY external_id"
    ),
    "deployment_statuses": (
        "SELECT d.external_id, s.github_status_id, s.state, s.created_at FROM deployment_statuses s "
        "JOIN deployments d ON d.id = s.deployment_id "
        "WHERE d.repo_id = %(repo)s AND d.external_id = ANY(%(deployments)s) ORDER BY s.github_status_id"
    ),
}


def dump(pg_query, **params):
    return {name: pg_query(sql, params) for name, sql in DUMPS.items()}


def jobs_open(pg_query, run):
    """Jobs of this run's deliveries that are not done yet."""
    return pg_query(
        "SELECT count(*) AS n FROM jobs WHERE dedupe_key LIKE %s AND status <> 'done'",
        (f"delivery:t26-{run}-%",),
    )[0]["n"]


def test_T26_backfill_equals_webhooks(github_webhook, mock_github, pg_query, wait_for):
    """GH-026: 2 PRs replayed as webhooks, then removed and backfilled from the same objects, give equal rows."""
    run = uuid4().hex[:8]
    a = 300_000 + int(run, 16) % 300_000  # merged PR
    b = a + 1  # open PR
    c = a + 2  # draft PR from a deleted fork
    review_a, review_b = 7_100_000 + a, 7_100_000 + b
    comment_a = 6_100_000 + a
    thread_a = f"PRRT_t26_{run}"
    check_a, suite_a = 8_200_000 + a, 8_300_000 + a
    deployment_id = 9_300_000 + a
    created_a, active_a, closed_a = (
        "2026-11-18T08:00:00Z",
        "2026-11-19T10:00:00Z",
        "2026-11-20T10:00:00Z",
    )
    created_b = updated_b = "2026-11-21T09:00:00Z"
    created_c = updated_c = "2026-11-22T09:00:00Z"

    def pr(number, head, updated, created, **extra):
        return {
            "number": number,
            "pull_request": {
                "id": 5_100_000 + number,
                "number": number,
                "head": {"sha": sha(run, f"head-{number}")},
                "base": {"sha": sha(run, "base")},
                "created_at": created,
                "updated_at": updated,
                **extra,
            },
        }

    sent = []  # (event, file, delivery name, patch) in the order they are posted

    def make(event, file, name, patch):
        sent.append((event, file, name, patch))
        return deep_merge(load_payload(event, file), patch)

    head_a, head_b = sha(run, f"head-{a}"), sha(run, f"head-{b}")
    make(
        "pull_request",
        "opened.json",
        "opened-a",
        pr(a, head_a, created_a, created_a),
    )
    approved_a = make(
        "pull_request_review",
        "approved.json",
        "review-a",
        {
            "review": {
                "id": review_a,
                "commit_id": head_a,
                "submitted_at": active_a,
            },
            **pr(a, head_a, created_a, created_a),
        },
    )
    comment_payload = make(
        "pull_request_review_comment",
        "created.json",
        "comment-a",
        {
            "comment": {
                "id": comment_a,
                "pull_request_review_id": review_a,
                "commit_id": head_a,
                "original_commit_id": head_a,
            },
            **pr(a, head_a, created_a, created_a),
        },
    )
    comment_obj = comment_payload["comment"]
    resolved_a = make(
        "pull_request_review_thread",
        "resolved.json",
        "thread-a",
        {
            "thread": {"node_id": thread_a, "comments": [comment_obj]},
            **pr(a, head_a, active_a, created_a),
        },
    )
    check_payload = make(
        "check_run",
        "completed_success.json",
        "check-a",
        {
            "check_run": {
                "id": check_a,
                "head_sha": head_a,
                "check_suite": {"id": suite_a, "head_sha": head_a},
            }
        },
    )
    merged_a = make(
        "pull_request",
        "closed_merged_alpha.json",
        "merged-a",
        pr(
            a,
            head_a,
            closed_a,
            created_a,
            closed_at=closed_a,
            merged_at=closed_a,
            merge_commit_sha=sha(run, "merge-a"),
        ),
    )
    opened_b = make(
        "pull_request",
        "opened.json",
        "opened-b",
        pr(b, head_b, updated_b, created_b),
    )
    commented_b = make(
        "pull_request_review",
        "commented.json",
        "review-b",
        {
            "review": {
                "id": review_b,
                "commit_id": head_b,
                "submitted_at": updated_b,
            },
            **pr(b, head_b, updated_b, created_b),
        },
    )
    head_c = sha(run, f"head-{c}")
    draft_c = make(
        "pull_request",
        "opened_draft.json",
        "opened-c",
        {
            **pr(c, head_c, updated_c, created_c),
            "pull_request": {
                **pr(c, head_c, updated_c, created_c)["pull_request"],
                "draft": True,
                "head": {"sha": head_c, "repo": None},  # the fork was deleted
            },
        },
    )
    deployment_payload = make(
        "deployment",
        "created_production.json",
        "deployment",
        {
            "deployment": {
                "id": deployment_id,
                "sha": sha(run, "merge-a"),
                "created_at": closed_a,
            }
        },
    )
    status_payload = make(
        "deployment_status",
        "success_production.json",
        "status",
        {
            "deployment": {
                "id": deployment_id,
                "sha": sha(run, "merge-a"),
                "created_at": closed_a,
            },
            "deployment_status": {"id": deployment_id + 1, "created_at": closed_a},
        },
    )
    assert merged_a["pull_request"]["merged"] is True

    for number in (a, b, c):
        mock_github.add_route(
            "GET",
            f"/repos/acme/alpha/pulls/{number}/commits",
            [commit(run, f"c1-{number}"), commit(run, f"c2-{number}", f"c1-{number}")],
        )
    for event, file, name, patch in sent:
        response = github_webhook(
            event, file, patch=patch, delivery_id=f"t26-{run}-{name}"
        )
        assert response.status_code == 202, (name, response.text)
    wait_for(
        lambda: jobs_open(pg_query, run) == 0,
        timeout=90,
        message="every webhook job of the run is done",
    )
    # the webhook's comment_attribution job retries while this test's fake repo cannot be fetched (T28), and a live job
    # would absorb the backfill's own enqueue (dedupe): end it, so the backfill's job is visible on its own below
    wait_for(
        lambda: (
            not pg_query(
                "SELECT 1 FROM jobs WHERE kind = 'comment_attribution' AND dedupe_key = %s AND status = 'running'",
                (f"cattr:{comment_a}",),
            )
        ),
        timeout=60,
        message="the webhook's comment_attribution job is not running",
    )
    pg_query(
        "UPDATE jobs SET status = 'done' WHERE kind = 'comment_attribution' AND dedupe_key = %s "
        "AND status IN ('queued', 'parked')",
        (f"cattr:{comment_a}",),
    )

    repo = pg_query(
        "SELECT id, org_id FROM repos WHERE provider = 'github' AND external_id = %s",
        (ALPHA,),
    )[0]
    params = {
        "repo": repo["id"],
        "numbers": [a, b, c],
        "checks": [check_a],
        "deployments": [str(deployment_id)],
    }
    from_webhooks = dump(pg_query, **params)
    assert len(from_webhooks["pull_requests"]) == 3
    assert [r["state"] for r in from_webhooks["pull_requests"]] == [
        "merged",
        "open",
        "open",
    ]
    assert len(from_webhooks["pr_commits"]) == 6
    assert from_webhooks["pull_requests"][2]["draft"] is True
    assert from_webhooks["pull_requests"][2]["head_repo_full_name"] is None
    assert len(from_webhooks["pr_reviews"]) == 2
    assert len(from_webhooks["pr_review_comments"]) == 1
    assert from_webhooks["pr_review_comments"][0]["thread_id"] == thread_a
    assert len(from_webhooks["pr_review_threads"]) == 1
    assert len(from_webhooks["check_runs"]) == 1
    assert len(from_webhooks["deployments"]) == 1
    assert len(from_webhooks["deployment_statuses"]) == 1
    assert {(e["number"], e["action"]) for e in from_webhooks["pr_events"]} == {
        (a, "opened"),
        (a, "closed"),
        (b, "opened"),
        (c, "opened"),
    }

    # remove what the webhooks wrote
    pg_query(
        "DELETE FROM pull_requests WHERE repo_id = %s AND number = ANY(%s)",
        (repo["id"], [a, b, c]),
    )
    pg_query(
        "DELETE FROM check_runs WHERE repo_id = %s AND github_check_run_id = %s",
        (repo["id"], check_a),
    )
    pg_query(
        "DELETE FROM deployments WHERE repo_id = %s AND external_id = %s",
        (repo["id"], str(deployment_id)),
    )
    assert not any(dump(pg_query, **params).values())

    # GitHub now serves the same objects as history
    def serve(path, body, **kwargs):
        mock_github.add_route("GET", f"/repos/acme/alpha/{path}", body, **kwargs)

    serve(
        "pulls",
        [draft_c["pull_request"], opened_b["pull_request"], merged_a["pull_request"]],
    )
    serve(f"pulls/{c}", draft_c["pull_request"])
    serve(f"pulls/{c}/reviews", [])
    serve(f"pulls/{c}/comments", [])
    serve(f"issues/{c}/timeline", [])
    serve(f"pulls/{a}", merged_a["pull_request"])
    serve(f"pulls/{b}", opened_b["pull_request"])
    serve(f"pulls/{a}/reviews", [approved_a["review"]])
    serve(f"pulls/{b}/reviews", [commented_b["review"]])
    serve(f"pulls/{a}/comments", [comment_obj])
    serve(f"pulls/{b}/comments", [])
    serve(
        f"issues/{a}/timeline",
        [
            {"event": "closed", "actor": {"id": 501}, "created_at": closed_a},
            {"event": "merged", "actor": {"id": 501}, "created_at": closed_a},
        ],
    )
    serve(f"issues/{b}/timeline", [])
    serve(
        f"commits/{head_a}/check-runs",
        {"total_count": 1, "check_runs": [check_payload["check_run"]]},
    )
    serve(
        f"commits/{sha(run, 'merge-a')}/check-runs",
        {"total_count": 0, "check_runs": []},
    )
    serve("deployments", [deployment_payload["deployment"]])
    serve(
        f"deployments/{deployment_id}/statuses", [status_payload["deployment_status"]]
    )
    sender = resolved_a["sender"]["id"]
    first = resolved_a["thread"]["comments"][0]
    thread_node = {
        "id": thread_a,
        "isResolved": True,
        "path": first["path"],
        "line": first["line"],
        "diffSide": first["side"],
        "resolvedBy": {"databaseId": sender},
        "comments": {"nodes": [{"databaseId": comment_a, "createdAt": closed_a}]},
    }

    def threads(nodes):
        return {
            "data": {
                "repository": {
                    "pullRequest": {
                        "reviewThreads": {
                            "pageInfo": {"hasNextPage": False, "endCursor": None},
                            "nodes": nodes,
                        }
                    }
                }
            }
        }

    mock_github.add_route(
        "POST", "/graphql", threads([thread_node]), body_contains=f'"number":{a},'
    )
    for number in (b, c):
        mock_github.add_route(
            "POST", "/graphql", threads([]), body_contains=f'"number":{number},'
        )

    # a unique `since` gives this run its own progress row
    since = datetime(2025, 1, 1, tzinfo=UTC) + timedelta(
        seconds=int(run, 16) % 1_000_000
    )
    since_text = since.strftime("%Y-%m-%dT%H:%M:%S.000Z")
    dedupe = f"backfill:{repo['id']}"
    wait_for(
        lambda: (
            not pg_query(
                "SELECT 1 FROM jobs WHERE kind = 'github_backfill' AND dedupe_key = %s "
                "AND status IN ('queued', 'running', 'parked')",
                (dedupe,),
            )
        ),
        timeout=120,
        message="no other backfill of alpha is active",
    )
    pg_query(
        "INSERT INTO jobs (id, org_id, kind, payload, dedupe_key, priority) "
        "VALUES (gen_random_uuid(), %s, 'github_backfill', %s::jsonb, %s, -10)",
        (
            repo["org_id"],
            json.dumps({"repo_id": str(repo["id"]), "since": since_text}),
            dedupe,
        ),
    )

    def progress():
        return pg_query(
            "SELECT stage, prs_done FROM backfill_progress WHERE repo_id = %s AND since = %s::timestamptz",
            (repo["id"], since_text),
        )

    wait_for(
        lambda: progress() == [{"stage": "done", "prs_done": 3}],
        timeout=120,
        message="the backfill finished both PRs",
    )
    from_backfill = dump(pg_query, **params)
    assert from_backfill == from_webhooks

    # the backfill did not queue reconciliation for history (it has no notes), only the cheap comment attribution
    pr_ids = [
        row["id"]
        for row in pg_query(
            "SELECT id FROM pull_requests WHERE repo_id = %s AND number = ANY(%s)",
            (repo["id"], [a, b, c]),
        )
    ]
    assert not pg_query(
        "SELECT kind FROM jobs WHERE kind IN ('reconcile_merge', 'reconcile_sync', 'pr_snapshot', 'pr_final') "
        "AND payload->>'pr_id' = ANY(%s)",
        ([str(i) for i in pr_ids],),
    )
    # the backfill queued its own comment_attribution job at priority -10 (the webhook's was ended above): exactly one
    # such row, for this comment, and never more than one live job for any comment of these PRs
    backfill_jobs = pg_query(
        "SELECT (payload->>'comment_id')::bigint AS comment_id FROM jobs "
        "WHERE kind = 'comment_attribution' AND dedupe_key = %s AND priority = -10",
        (f"cattr:{comment_a}",),
    )
    assert [r["comment_id"] for r in backfill_jobs] == [comment_a]
    comment_ids = [
        r["github_comment_id"] for r in dump(pg_query, **params)["pr_review_comments"]
    ]
    assert comment_ids == [comment_a]
    for comment_id in comment_ids:
        live = pg_query(
            "SELECT 1 FROM jobs WHERE kind = 'comment_attribution' AND dedupe_key = %s "
            "AND status IN ('queued', 'running', 'parked')",
            (f"cattr:{comment_id}",),
        )
        assert len(live) <= 1, comment_id


def git(*args, cwd=None):
    return subprocess.run(
        ["git", *args], cwd=cwd, env=GIT_ENV, check=True, capture_output=True, text=True
    ).stdout.strip()


def push_commits(remote, count):
    """Push `count` commits to main of the bare `remote`."""
    with tempfile.TemporaryDirectory(prefix="t26-work-") as work:
        git("init", "--quiet", "--initial-branch=main", cwd=work)
        for n in range(count):
            git("commit", "--quiet", "--allow-empty", "-m", f"t26 commit {n}", cwd=work)
        git("push", "--quiet", "--force", str(remote.path), "main", cwd=work)


def hand_to_worker(path):
    """chown a remote to the worker's uid (the gitops runner refuses a root-owned `file://` remote)."""
    os.chown(path, WORKER_UID, WORKER_UID)
    for root, dirs, files in os.walk(path):
        for name in dirs + files:
            os.chown(os.path.join(root, name), WORKER_UID, WORKER_UID)


def test_T26_fresh_install_backfills_every_repo(
    bare_remote, github_webhook, pg_query, wait_for, clock
):
    """GH-025, GH-027: an installation event gives a finished backfill for all three fixture repos."""
    for name in ("alpha", "beta", "gamma"):
        remote = bare_remote(f"acme/{name}")
        push_commits(remote, 2)
        hand_to_worker(remote.path)
    started = pg_query("SELECT now() AS t")[0]["t"]

    assert github_webhook("installation", "created.json").status_code in (200, 202)
    # a repo_sync or backfill of an earlier test run may sit in a retry backoff: make it due
    clock.advance(timedelta(hours=1))

    def all_done():
        rows = pg_query(
            "SELECT r.external_id FROM backfill_progress b JOIN repos r ON r.id = b.repo_id "
            "WHERE r.provider = 'github' AND r.external_id IN ('1001', '1002', '1003') "
            "AND b.stage = 'done' AND b.updated_at > %s",
            (started,),
        )
        return {row["external_id"] for row in rows} == {"1001", "1002", "1003"}

    wait_for(
        all_done, timeout=120, message="a finished backfill for alpha, beta and gamma"
    )

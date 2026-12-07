"""T30 e2e: `facts_sync` copies Postgres rows into ClickHouse through the full stack.

Implements FCT-001, FCT-002, FCT-004 to FCT-008, FCT-013, FCT-014, PRD-012. The stack is shared with other tests and
runs, and the `org` fixture deletes only Postgres rows, so every test works in its own org (or its own PR) and compares
only its own rows. The worker's schedule runs `facts_sync` every 120 s of real time.
"""

import hashlib
from uuid import uuid4

PAIRS = (
    ("pull_requests", "fact_pr"),
    ("pr_reviews", "fact_pr_review"),
    ("pr_review_comments", "fact_pr_review_comment"),
    ("check_runs", "fact_check_run"),
    ("pushes", "fact_push"),
    ("deployments", "fact_deployment"),
    ("repo_commits", "repo_commits"),
    ("note_sessions", "note_sessions"),
    ("note_ranges", "note_ranges"),
)


def sha(run, name):
    return hashlib.sha1(f"t30-{run}-{name}".encode()).hexdigest()


def seed(pg_query, org_id, run):
    """One row in every source table of `org_id`."""
    repo_id, pr_id = str(uuid4()), str(uuid4())
    pg_query(
        "INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key) "
        "VALUES (%s, %s, 'github', %s, %s, %s, %s)",
        (
            repo_id,
            org_id,
            f"t30-{run}",
            f"acme/t30-{run}",
            f"github.com/acme/t30-{run}",
            f"github.com/acme/t30-{run}",
        ),
    )
    pg_query(
        "INSERT INTO pull_requests (id, org_id, repo_id, number, external_id, base_ref, head_ref, state, opened_at) "
        "VALUES (%s, %s, %s, 1, %s, 'main', 'feature', 'merged', '2026-11-01T10:00:00Z')",
        (pr_id, org_id, repo_id, f"t30-pr-{run}"),
    )
    pg_query(
        "INSERT INTO pr_reviews (org_id, github_review_id, pr_id, state, submitted_at) "
        "VALUES (%s, %s, %s, 'approved', '2026-11-02T10:00:00Z')",
        (org_id, 9_000_000_000 + int(run, 16), pr_id),
    )
    pg_query(
        "INSERT INTO pr_review_comments (org_id, github_comment_id, pr_id, path, commit_id, github_created_at) "
        "VALUES (%s, %s, %s, 'a.ts', %s, '2026-11-02T11:00:00Z')",
        (org_id, 9_100_000_000 + int(run, 16), pr_id, sha(run, "c")),
    )
    pg_query(
        "INSERT INTO check_runs (org_id, github_check_run_id, repo_id, head_sha, name, conclusion) "
        "VALUES (%s, %s, %s, %s, 'ci', 'success')",
        (org_id, 9_200_000_000 + int(run, 16), repo_id, sha(run, "c")),
    )
    pg_query(
        "INSERT INTO pushes (id, org_id, repo_id, delivery_id, ref, before_sha, after_sha, pushed_at) "
        "VALUES (%s, %s, %s, %s, 'refs/heads/main', %s, %s, '2026-11-01T10:00:00Z')",
        (str(uuid4()), org_id, repo_id, f"t30-{run}", sha(run, "a"), sha(run, "b")),
    )
    pg_query(
        "INSERT INTO deployments (id, org_id, repo_id, provider, external_id, sha, environment, is_production) "
        "VALUES (%s, %s, %s, 'github_deployments', %s, %s, 'production', true)",
        (str(uuid4()), org_id, repo_id, f"t30-{run}", sha(run, "c")),
    )
    pg_query(
        "INSERT INTO repo_commits (org_id, repo_id, commit_sha, in_production_at) "
        "VALUES (%s, %s, %s, '2026-11-04T10:00:00Z')",
        (org_id, repo_id, sha(run, "c")),
    )
    pg_query(
        "INSERT INTO notes (org_id, commit_sha, current_version, content, content_sha256, parse_status) "
        "VALUES (%s, %s, 1, 'x', 'x', 'ok')",
        (org_id, sha(run, "c")),
    )
    pg_query(
        "INSERT INTO note_sessions (org_id, commit_sha, session_key, agent, model) "
        "VALUES (%s, %s, 's1', 'claude', 'opus')",
        (org_id, sha(run, "c")),
    )
    pg_query(
        "INSERT INTO note_ranges (org_id, commit_sha, file_path, session_key, start_line, end_line) "
        "VALUES (%s, %s, 'a.ts', 's1', 1, 5)",
        (org_id, sha(run, "c")),
    )


def test_T30_counts_match(org, pg_query, ch_query, wait_for):
    """Every Postgres table has the same count in its ClickHouse copy, counted with FINAL (FCT-002, FCT-005, FCT-014)."""
    run = uuid4().hex[:8]
    record = org(f"t30-{run}")
    seed(pg_query, record["id"], run)

    def matches():
        for source, target in PAIRS:
            pg = pg_query(
                f"SELECT count(*) AS n FROM {source} WHERE org_id = %s", (record["id"],)
            )[0]["n"]
            ch = ch_query(
                f"SELECT count() AS n FROM {target} FINAL WHERE org_id = {{o:UUID}}",
                {"o": record["id"]},
            )[0]["n"]
            if int(ch) != pg:
                return False
        return True

    wait_for(
        matches,
        timeout=200,
        interval=5,
        message="every ClickHouse copy matches its Postgres table",
    )
    commit = ch_query(
        "SELECT in_production_at FROM repo_commits FINAL WHERE org_id = {o:UUID}",
        {"o": record["id"]},
    )
    assert commit[0]["in_production_at"].startswith("2026-11-04")
    merged = ch_query(
        "SELECT state, org_id FROM fact_pr FINAL WHERE org_id = {o:UUID}",
        {"o": record["id"]},
    )
    assert merged == [{"state": "merged", "org_id": record["id"]}]
    watermarks = pg_query("SELECT table_name FROM facts_sync_watermarks")
    assert {"pull_requests", "pr_reviews", "notes", "repo_commits"} <= {
        w["table_name"] for w in watermarks
    }


def test_T30_other_orgs_rows_never_cross(org, pg_query, ch_query, wait_for):
    """Two orgs: each ClickHouse row keeps its own org_id (FCT-002, FCT-014)."""
    run = uuid4().hex[:8]
    first, second = org(f"t30a-{run}"), org(f"t30b-{run}")
    seed(pg_query, first["id"], f"a{run}"[:8])
    wait_for(
        lambda: (
            int(
                ch_query(
                    "SELECT count() AS n FROM fact_pr FINAL WHERE org_id = {o:UUID}",
                    {"o": first["id"]},
                )[0]["n"]
            )
            == 1
        ),
        timeout=200,
        interval=5,
        message="the first org's PR is copied",
    )
    assert (
        int(
            ch_query(
                "SELECT count() AS n FROM fact_pr FINAL WHERE org_id = {o:UUID}",
                {"o": second["id"]},
            )[0]["n"]
        )
        == 0
    )


def test_T30_webhook_pr_reaches_clickhouse(
    github_webhook, mock_github, pg_query, ch_query, wait_for
):
    """A PR, its review and a comment delivered as webhooks reach fact_pr, fact_pr_review and fact_pr_review_comment."""
    run = uuid4().hex[:8]
    number = 100_000 + int(run, 16) % 800_000
    review_id, comment_id = 7_000_000 + number, 6_000_000 + number
    mock_github.add_route(
        "GET",
        f"/repos/acme/alpha/pulls/{number}/commits",
        [
            {
                "sha": sha(run, "c1"),
                "commit": {
                    "author": {
                        "email": "alice@acme.example",
                        "date": "2026-11-19T09:00:00Z",
                    },
                    "committer": {
                        "email": "alice@acme.example",
                        "date": "2026-11-19T09:00:00Z",
                    },
                    "message": "Commit c1",
                },
                "parents": [],
            }
        ],
    )
    pull_request = {
        "number": number,
        "id": 5_000_000 + number,
        "head": {"sha": sha(run, "c1")},
        "base": {"sha": sha(run, "base")},
        "updated_at": "2026-11-20T10:10:00Z",
    }
    base = {"number": number, "pull_request": pull_request}
    posts = (
        ("pull_request", "opened.json", "opened", base),
        (
            "pull_request_review",
            "approved.json",
            "review",
            {
                **base,
                "review": {
                    "id": review_id,
                    "commit_id": sha(run, "c1"),
                    "submitted_at": "2026-11-20T10:10:00Z",
                },
            },
        ),
        (
            "pull_request_review_comment",
            "created.json",
            "comment",
            {
                **base,
                "comment": {
                    "id": comment_id,
                    "pull_request_review_id": review_id,
                    "commit_id": sha(run, "c1"),
                    "original_commit_id": sha(run, "c1"),
                },
            },
        ),
    )
    for event, payload_file, name, patch in posts:
        response = github_webhook(
            event, payload_file, patch=patch, delivery_id=f"t30-{run}-{name}"
        )
        assert response.status_code == 202, (name, response.text)

    def pr_row():
        rows = pg_query(
            "SELECT id, org_id FROM pull_requests WHERE number = %s AND org_id IN "
            "(SELECT org_id FROM repos WHERE external_id = '1001')",
            (number,),
        )
        return rows[0] if rows else None

    pr = wait_for(pr_row, timeout=60, message="the PR row exists")

    def copied():
        counts = [
            ch_query(
                f"SELECT count() AS n FROM {table} FINAL "
                f"WHERE org_id = {{o:UUID}} AND {column} = {value}",
                {"o": str(pr["org_id"])},
            )[0]["n"]
            for table, column, value in (
                ("fact_pr", "number", number),
                ("fact_pr_review", "review_id", review_id),
                ("fact_pr_review_comment", "comment_id", comment_id),
            )
        ]
        return [int(n) for n in counts] == [1, 1, 1]

    wait_for(
        copied,
        timeout=200,
        interval=5,
        message="the PR, review and comment are in ClickHouse",
    )

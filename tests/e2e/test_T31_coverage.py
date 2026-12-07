"""T31 e2e: GET /v1/coverage and GET /v1/clients through the full stack.

Implements ATT-027, ATT-028, ATT-029, ATT-030 (the integration tests cover every case with seeded rows; here the
numbers come from commits the real worker landed). The stack is shared with other tests: the repo row is read in a
window that holds only this test's commits (TS20 item 6: read shared state scoped to your own ids).
"""

from datetime import timedelta
from urllib.parse import quote
from uuid import uuid4

from test_T24_landed import (
    PlainRepo,
    _email,
    _lines,
    commit_row,
    ensure_repo,
    land,
)


def _window(pg_query, repo_id, shas):
    """`from` and `to` (RFC 3339) around exactly the landed_at values of `shas`."""
    rows = pg_query(
        "SELECT min(landed_at) AS first, max(landed_at) AS last FROM repo_commits "
        "WHERE repo_id = %s AND commit_sha = ANY(%s)",
        (repo_id, list(shas)),
    )[0]
    return (
        quote(rows["first"].isoformat(), safe=""),
        quote((rows["last"] + timedelta(milliseconds=1)).isoformat(), safe=""),
    )


def test_T31_repo_coverage(
    stack,
    dev_user,
    bare_remote,
    github_webhook,
    pg_query,
    wait_for,
    clock,
):
    """06 M4: 2 tracked commits (git-ai running) and 1 plain commit that turns `untracked` after 25 h and a sweep:
    the repo row of `acme/alpha` is 2 tracked, 1 untracked, coverage 0.667 (ATT-027, ATT-028)."""
    remote = bare_remote("acme/alpha")
    email = _email("covdev")
    dev = dev_user(email)
    repo = dev.clone(remote)
    c1 = dev.commit(repo, "one", {f"t31-{uuid4().hex[:6]}.txt": _lines(4)})
    c2 = dev.commit(repo, "two", {f"t31-{uuid4().hex[:6]}.txt": _lines(3)})
    dev.push(repo)
    for sha in (c1, c2):
        dev.wait_note_server(sha)
    plain = PlainRepo(remote, _email("nogitai"))
    c3 = plain.commit({"plain.txt": _lines(5)})
    plain.push()
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    land(github_webhook, remote, "0" * 40, c3)

    def landed():
        rows = [commit_row(pg_query, alpha, sha) for sha in (c1, c2, c3)]
        return rows if all(r is not None and r["landed"] for r in rows) else None

    rows = wait_for(landed, timeout=90, message="the three commits landed")
    assert [r["tracking"] for r in rows] == ["tracked", "tracked", "pending"]

    clock.advance(timedelta(hours=25))
    pg_query(
        "INSERT INTO jobs (id, org_id, kind, dedupe_key, payload, status, run_after) "
        "SELECT gen_random_uuid(), org_id, 'sweep', 'sweep', '{}'::jsonb, 'queued', now() FROM repos WHERE id = %s "
        "ON CONFLICT DO NOTHING",
        (alpha,),
    )
    wait_for(
        lambda: commit_row(pg_query, alpha, c3)["tracking"] == "untracked",
        timeout=90,
        message="the sweep made the plain commit untracked",
    )

    first, last = _window(pg_query, alpha, (c1, c2, c3))
    # the earlier web session is older than its 12 h lifetime on the advanced clock: sign in again
    session = stack.session(email)

    def row():
        response = session.get(
            f"/v1/coverage?scope=repo&from={first}&to={last}",
        )
        assert response.status_code == 200, response.text
        found = [r for r in response.json() if r["id"] == alpha]
        return found[0] if found else None

    got = wait_for(row, timeout=30, message="the alpha coverage row")
    assert (got["scope"], got["name"]) == ("repo", "acme/alpha")
    assert (got["tracked"], got["bot"], got["untracked"], got["pending"]) == (
        2,
        0,
        1,
        0,
    )
    assert got["coverage"] == 0.667


def test_T31_idempotent_reads(stack, dev_user, pg_query):
    """Calling the same coverage and client URLs twice returns identical bodies and writes no rows."""
    dev = dev_user(_email("covread"))
    urls = (
        "/v1/coverage?scope=repo",
        "/v1/coverage?scope=team",
        "/v1/clients",
        "/v1/clients?group_by=version",
    )
    counts_sql = "SELECT count(*) AS audit FROM audit_log"
    # make sure the session row and settings reads of the first call are not counted as writes of the second
    for url in urls:
        assert dev.session.get(url).status_code == 200
    before = pg_query(counts_sql)[0]
    for url in urls:
        first = dev.session.get(url)
        second = dev.session.get(url)
        assert first.status_code == second.status_code == 200
        assert first.text == second.text, url
    assert pg_query(counts_sql)[0] == before

"""I3 integration scenarios: the GitHub side end to end (docs/tasks/I3-github.md).

Each requirement ID is named in the docstring of the test that asserts it. IDs of the card that no test here really
asserts are listed in docs/integration/I3-report.md as "partly" or "not verified": GH-003, GH-043, ATT-003.

Sleeps: the `time.sleep(1.3)` calls are the client wall-clock debounce of 09 TS20 item 3 (a known_human checkpoint within
1 s of an AI checkpoint is dropped); they are not waits for the server. Everything the server does is awaited with
`wait_for` on a positive signal.

Helpers of earlier tasks are imported, not copied (T24's plain-git repo, `land`, `facts`; T25's PR payload builders; T26's
equivalence scenario; T28's comment helpers; T29's production history; T23's mirror helpers). The stack is shared with
other tests and runs, so every test makes its own commits, PR numbers and delivery ids and reads only those; the totals
of the coverage test are read in a window that holds only this module's commits. Remotes are bare repos under /remotes
that the worker fetches as `file:///remotes/{full_name}.git`, handed to the worker's uid before each webhook (T23).
"""

import hashlib
import hmac
import importlib.util
import json
import subprocess
import time
import uuid
from datetime import UTC, datetime, timedelta
from pathlib import Path
from urllib.parse import quote

import pytest
import test_T26_equivalence
from test_I2_scenarios import _committed_event, _upload_metrics
from test_T23_mirrors import MIRROR_ROOT
from test_T23_mirrors import hand_to_worker as _hand_to_worker
from test_T23_mirrors import push_commits as _push_commits
from test_T24_landed import (
    AI_SESSION_KEY,
    NOTES,
    PlainRepo,
    _email,
    _lines,
    commit_row,
    ensure_repo,
    facts,
    hand_to_worker,
    land,
    upload_note_as_service,
)
from test_T25_rows import commit as pr_commit
from test_T25_rows import pr_patch, sha
from test_T27_identity import ALICE
from test_T28_comment_attribution import new_pr, post_comment, wait_target
from test_T29_production import _when, counts, deploy, history, marks, times
from test_T29_production import wait_mark_done as _wait_mark_done

BOT_EMAIL = "198982749+copilot-swe-agent[bot]@users.noreply.github.com"
DEPENDABOT_EMAIL = "49699333+dependabot[bot]@users.noreply.github.com"
DEFAULT_ORG = "SELECT id::text AS id FROM orgs WHERE is_default"


def _run():
    return uuid.uuid4().hex[:8]


@pytest.fixture(autouse=True)
def _restore_server_clock(stack, clock):
    """Several tests here move the server clock by 1 to 25 hours, past the web session lifetime. The `clock` fixture
    resets the time afterwards, but the server has by then expired the sessions it saw while the clock was ahead, and
    the harness caches one admin session (`stack.admin`) for the whole run: the later tests of other files (T12, T15,
    T21) got 401 from it. So after every test that moved the clock this resets it and drops the cached admin session
    (the next `stack.admin` signs in again)."""
    yield
    if abs((clock.now() - datetime.now(UTC)).total_seconds()) > 60:
        clock.reset()
        stack._admin = None


def _sweep_now(pg_query, repo_id):
    """Queue the org's `sweep` now (the schedule would run it within 15 minutes)."""
    pg_query(
        "INSERT INTO jobs (id, org_id, kind, dedupe_key, payload, status, run_after) "
        "SELECT gen_random_uuid(), org_id, 'sweep', 'sweep', '{}'::jsonb, 'queued', now() FROM repos WHERE id = %s "
        "ON CONFLICT DO NOTHING",
        (repo_id,),
    )


def _landed(pg_query, wait_for, repo_id, *shas, timeout=90):
    def check():
        rows = [commit_row(pg_query, repo_id, s) for s in shas]
        return rows if all(r is not None and r["landed"] for r in rows) else None

    return wait_for(check, timeout=timeout, message=f"{shas} landed")


def _dev_with_base(dev_user, remote, label):
    """A developer with a clone of `remote` that holds one pushed base commit, and the remote handed to the worker."""
    dev = dev_user(_email(label))
    repo = dev.clone(remote)
    dev.git("commit", "--quiet", "--allow-empty", "-m", "base", cwd=repo)
    base = dev.git("rev-parse", "HEAD", cwd=repo).stdout.strip()
    dev.push(repo)
    hand_to_worker(remote.path)
    dev.git("config", "--global", "--add", "safe.directory", "*", cwd=repo)
    return dev, repo, base


# ---- install, mirrors, webhooks (T22, T23) ------------------------------------------------------------------------


def test_I3_install_creates_repos(
    bare_remote, github_webhook, pg_query, wait_for, clock
):
    """GH-009, GH-010, GH-012: `installation.created` gives 3 repos, a finished `repo_sync` each, and a mirror each."""
    heads = {}
    for name in ("alpha", "beta", "gamma"):
        remote = bare_remote(f"acme/{name}")
        heads[name] = _push_commits(remote, 3)[-1]
        _hand_to_worker(remote.path)
    delivery = f"i3-install-{_run()}"
    assert github_webhook(
        "installation", "created.json", delivery_id=delivery
    ).status_code in (200, 202)
    # a repo_sync of an earlier test run may sit in a retry backoff: make it due
    clock.advance(timedelta(hours=1))

    def ready():
        rows = pg_query(
            "SELECT id::text AS id, full_name, mirror_path, last_fetched_at FROM repos "
            "WHERE provider = 'github' AND external_id IN ('1001', '1002', '1003') AND active"
        )
        if len(rows) != 3:
            return None
        for row in rows:
            name = row["full_name"].split("/")[1]
            mirror = MIRROR_ROOT / f"{row['id']}.git"
            tip = subprocess.run(
                [
                    "git",
                    "-c",
                    "safe.directory=*",
                    "--git-dir",
                    str(mirror),
                    "rev-parse",
                    "refs/heads/main",
                ],
                capture_output=True,
                text=True,
                check=False,
            )
            if (
                not mirror.is_dir()
                or tip.stdout.strip() != heads[name]
                or row["last_fetched_at"] is None
            ):
                return None
        return rows

    rows = wait_for(
        ready, timeout=90, message="three repos with a mirror at the pushed tip"
    )
    for row in rows:
        mirror = MIRROR_ROOT / f"{row['id']}.git"
        assert row["mirror_path"] == str(mirror)
        # the job is marked done a moment after its fetch has updated the mirror: wait, do not read once
        wait_for(
            lambda repo=row["id"]: (
                pg_query(
                    "SELECT count(*) AS n FROM jobs WHERE kind = 'repo_sync' AND status = 'done' AND payload->>'repo_id' = %s",
                    (repo,),
                )[0]["n"]
                >= 1
            ),
            timeout=60,
            message=f"a finished repo_sync for {row['full_name']}",
        )
        # GH-012: the finished first sync queued the first landed scan and the backfill (awaited, not read at once)
        wait_for(
            lambda row=row: (
                {"landed_scan", "github_backfill"}
                <= {
                    r["kind"]
                    for r in pg_query(
                        "SELECT kind FROM jobs WHERE payload->>'repo_id' = %s",
                        (row["id"],),
                    )
                }
            ),
            timeout=60,
            message=f"landed_scan and github_backfill queued for {row['full_name']}",
        )


def test_I3_webhook_bad_signature(stack, pg_query):
    """GH-004: a wrong HMAC is answered 401 and nothing is stored."""
    delivery = f"i3-badsig-{_run()}"
    body = json.dumps({"zen": "keep it logically awesome"}).encode()
    wrong = "sha256=" + hmac.new(b"not-the-secret", body, hashlib.sha256).hexdigest()
    for signature in (wrong, None):
        headers = {
            "X-GitHub-Event": "ping",
            "X-GitHub-Delivery": delivery,
            "Content-Type": "application/json",
        }
        if signature is not None:
            headers["X-Hub-Signature-256"] = signature
        response = stack.post("/hooks/github", content=body, headers=headers)
        assert response.status_code == 401, (signature, response.text)
    assert (
        pg_query(
            "SELECT count(*) AS n FROM webhook_deliveries WHERE delivery_id = %s",
            (delivery,),
        )[0]["n"]
        == 0
    )
    assert (
        pg_query(
            "SELECT count(*) AS n FROM jobs WHERE dedupe_key LIKE %s",
            (f"%{delivery}%",),
        )[0]["n"]
        == 0
    )


def test_I3_webhook_redelivery_idempotent(github_webhook, pg_query, wait_for):
    """GH-005, GH-006, GH-007: the same delivery id twice gives one `webhook_deliveries` row and one job, and a
    delivery is answered in under 1 s (GH-006: no inline GitHub work)."""
    delivery = f"i3-redeliver-{_run()}"
    ensure = github_webhook(
        "installation", "created.json", delivery_id=f"i3-redeliver-install-{_run()}"
    )
    assert ensure.status_code in (200, 202)
    started = time.monotonic()
    first = github_webhook("pull_request", "opened.json", delivery_id=delivery)
    elapsed = time.monotonic() - started
    assert elapsed < 1.0, f"the webhook took {elapsed:.2f} s to answer (GH-006)"
    second = github_webhook("pull_request", "opened.json", delivery_id=delivery)
    assert first.status_code == 202 and second.status_code in (200, 202), (
        first.text,
        second.text,
    )
    wait_for(
        lambda: (
            pg_query(
                "SELECT count(*) AS n FROM jobs WHERE kind = 'pr_upsert' AND payload->>'delivery_id' = %s",
                (delivery,),
            )[0]["n"]
            == 1
        ),
        message="the pr_upsert job exists",
    )
    assert (
        pg_query(
            "SELECT count(*) AS n FROM webhook_deliveries WHERE delivery_id = %s",
            (delivery,),
        )[0]["n"]
        == 1
    )
    assert (
        pg_query(
            "SELECT count(*) AS n FROM jobs WHERE dedupe_key = %s",
            (f"delivery:{delivery}",),
        )[0]["n"]
        == 1
    )


# ---- pull requests and their rows (T25) ---------------------------------------------------------------------------


def test_I3_pr_lifecycle_rows(
    bare_remote, github_webhook, mock_github, pg_query, wait_for
):
    """GH-015, GH-017, GH-019, GH-020, GH-022, GH-023: a real push of a branch, then open, synchronize, review, comment,
    merge: rows in every PR table and in `pushes`."""
    run = _run()
    number = 100_000 + int(run, 16) % 800_000
    review_id, comment_id = 7_000_000 + number, 6_000_000 + number
    remote = bare_remote("acme/alpha")
    plain = PlainRepo(remote, _email("pr"))
    c1 = plain.commit({f"pr-{run}.txt": _lines(3)}, "c1")
    c2 = plain.commit({f"pr-{run}-b.txt": _lines(2)}, "c2")
    plain.push()
    hand_to_worker(remote.path)
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    mock_github.add_route(
        "GET",
        f"/repos/acme/alpha/pulls/{number}/commits",
        [
            {**pr_commit(run, "c1"), "sha": c1},
            {**pr_commit(run, "c2", "c1"), "sha": c2, "parents": [{"sha": c1}]},
        ],
    )

    def post(event, payload_file, name, patch):
        response = github_webhook(
            event, payload_file, patch=patch, delivery_id=f"i3-{run}-{name}"
        )
        assert response.status_code == 202, (name, response.text)

    ref = f"refs/heads/i3-{run}"
    pushed = [
        {
            "id": c2,
            "distinct": True,
            "message": "c2",
            "timestamp": "2026-11-19T09:00:00Z",
        }
    ]
    post(
        "push",
        "alpha_feature.json",
        "push-feature",
        {
            "ref": ref,
            "before": "0" * 40,
            "after": c2,
            "commits": pushed,
            "head_commit": pushed[0],
        },
    )
    head = pr_patch(run, number, "c2", "2026-11-20T10:00:00Z")
    head["pull_request"]["head"]["sha"] = c2
    post("pull_request", "opened.json", "opened", head)
    post(
        "pull_request",
        "synchronize.json",
        "synchronize",
        {**head, "before": c1, "after": c2},
    )
    review = {
        "review": {
            "id": review_id,
            "commit_id": c2,
            "submitted_at": "2026-11-20T10:10:00Z",
        },
        **head,
    }
    post("pull_request_review", "approved.json", "review", review)
    post(
        "pull_request_review_comment",
        "created.json",
        "comment",
        {
            "comment": {
                "id": comment_id,
                "pull_request_review_id": review_id,
                "commit_id": c2,
                "original_commit_id": c2,
            },
            **head,
        },
    )
    merged = pr_patch(
        run,
        number,
        "c2",
        "2026-11-20T10:20:00Z",
        closed_at="2026-11-20T10:20:00Z",
        merged_at="2026-11-20T10:20:00Z",
        merge_commit_sha=c2,
    )
    merged["pull_request"]["head"]["sha"] = c2
    post("pull_request", "closed_merged_alpha.json", "merged", merged)

    wait_for(
        lambda: (
            pg_query(
                "SELECT count(*) AS n FROM jobs WHERE dedupe_key LIKE %s AND status <> 'done'",
                (f"delivery:i3-{run}-%",),
            )[0]["n"]
            == 0
        ),
        timeout=90,
        message="every job of the run is done",
    )
    prs = pg_query(
        "SELECT id, state, head_sha FROM pull_requests WHERE repo_id = %s AND number = %s",
        (alpha, number),
    )
    assert len(prs) == 1 and prs[0]["state"] == "merged" and prs[0]["head_sha"] == c2
    pr_id = prs[0]["id"]
    assert {
        r["action"]
        for r in pg_query("SELECT action FROM pr_events WHERE pr_id = %s", (pr_id,))
    } >= {
        "opened",
        "synchronize",
        "closed",
    }
    assert [
        r["commit_sha"]
        for r in pg_query(
            "SELECT commit_sha FROM pr_commits WHERE pr_id = %s ORDER BY position",
            (pr_id,),
        )
    ] == [c1, c2]
    assert pg_query(
        "SELECT state FROM pr_reviews WHERE github_review_id = %s", (review_id,)
    ) == [{"state": "approved"}]
    assert pg_query(
        "SELECT pr_id FROM pr_review_comments WHERE github_comment_id = %s",
        (comment_id,),
    ) == [{"pr_id": pr_id}]
    assert pg_query(
        "SELECT ref, forced FROM pushes WHERE delivery_id = %s",
        (f"i3-{run}-push-feature",),
    ) == [{"ref": ref, "forced": False}]


# ---- landed scan, commit classes, facts (T24) ---------------------------------------------------------------------


def test_I3_merge_commit_landed_full_ancestry(
    dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
):
    """ATT-001, ATT-005, ATT-016, ATT-019, ATT-022: three AI-assisted commits merged with a merge commit all land as `tracked`; the clean
    merge commit is `merge` with no facts; the AI lines of the facts are the sum over the three commits."""
    remote = bare_remote("acme/alpha")
    dev, repo, base = _dev_with_base(dev_user, remote, "merge")
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    dev.git("checkout", "--quiet", "-b", "feature", cwd=repo)
    agent = fake_agent(dev, repo)
    agent.write("src/a1.py", _lines(5, "ai"))
    time.sleep(
        1.3
    )  # TS20 item 3: a known_human checkpoint within 1 s of an AI one is dropped
    dev.human_edit(repo, "src/h1.txt", _lines(2, "human"))
    c1 = dev.commit(repo, "c1")
    agent.write("src/a2.py", _lines(3, "ai"))
    c2 = dev.commit(repo, "c2")
    time.sleep(1.3)
    dev.human_edit(repo, "src/h3.txt", _lines(4, "human"))
    c3 = dev.commit(repo, "c3")
    dev.git("checkout", "--quiet", "main", cwd=repo)
    dev.git("merge", "--quiet", "--no-ff", "-m", "merge feature", "feature", cwd=repo)
    merge = dev.git("rev-parse", "HEAD", cwd=repo).stdout.strip()
    dev.push(repo)
    for s in (c1, c2, c3):
        dev.wait_note_server(s)
    land(github_webhook, remote, base, merge)
    rows = _landed(pg_query, wait_for, alpha, c1, c2, c3, merge)
    assert [r["tracking"] for r in rows] == ["tracked", "tracked", "tracked", "merge"]

    def totals():
        got = {
            r["origin_kind"]: int(r["lines"])
            for r in ch_query(
                "SELECT origin_kind, sum(lines) AS lines FROM fact_landed_attribution FINAL "
                "WHERE repo_id = {repo:UUID} AND commit_sha IN {shas:Array(String)} GROUP BY origin_kind",
                {
                    "repo": alpha,
                    "shas": "[" + ",".join(f"'{s}'" for s in (c1, c2, c3)) + "]",
                },
            )
        }
        return got if got == {"ai": 8, "human": 6} else None

    wait_for(
        totals, timeout=120, message="facts over the three commits are ai 8 and human 6"
    )
    assert facts(ch_query, alpha, merge) == []
    covered = pg_query(
        "SELECT count(*) FILTER (WHERE tracking IN ('tracked', 'bot')) AS covered, "
        "count(*) FILTER (WHERE tracking IN ('tracked', 'bot', 'untracked')) AS counted "
        "FROM repo_commits WHERE repo_id = %s AND landed AND commit_sha = ANY(%s)",
        (alpha, [c1, c2, c3, merge]),
    )[0]
    assert covered == {
        "covered": 3,
        "counted": 3,
    }  # the merge commit is outside the denominator (ATT-022)


def test_I3_conflicted_merge_counts_combined_diff(
    dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
):
    """ATT-005, ATT-015: a merge with a conflict resolved by the agent has a note and class `tracked`; only the lines of
    its combined diff are counted for it."""
    remote = bare_remote("acme/alpha")
    dev, repo, _ = _dev_with_base(dev_user, remote, "conflict")
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    path = f"src/conflict-{_run()}.py"
    dev.commit(repo, "shared", {path: _lines(4, "base")})
    dev.push(repo)
    dev.git("checkout", "--quiet", "-b", "feature", cwd=repo)
    dev.commit(repo, "feature side", {path: _lines(4, "feature")})
    dev.git("checkout", "--quiet", "main", cwd=repo)
    dev.commit(repo, "main side", {path: _lines(4, "mainline")})
    merge_try = dev.git(
        "merge", "--no-ff", "--no-commit", "feature", cwd=repo, check=False
    )
    assert merge_try.returncode != 0, "the merge was expected to conflict"
    agent = fake_agent(dev, repo)
    agent.write(path, _lines(6, "resolved"))
    dev.git("add", "-A", cwd=repo)
    dev.git("commit", "--quiet", "--no-edit", cwd=repo)
    dev.git_ai("await", "--timeout", "30", cwd=repo, check=False)
    merge = dev.git("rev-parse", "HEAD", cwd=repo).stdout.strip()
    dev.push(repo)
    note = dev.wait_note_server(merge)
    assert note, "the conflicted merge commit has a note"
    land(github_webhook, remote, "0" * 40, merge)
    [row] = _landed(pg_query, wait_for, alpha, merge)
    assert row["tracking"] == "tracked", row
    got = wait_for(
        lambda: facts(ch_query, alpha, merge),
        timeout=90,
        message="facts of the merge commit",
    )
    assert {g[0] for g in got} == {"tracked"}
    # only the combined-diff lines are counted: the 6 resolved lines the agent wrote, nothing of the 8 merged-in lines
    assert got == [("tracked", "ai", got[0][2], "claude", 6)], got


def test_I3_human_only_tracked(
    dev_user, bare_remote, github_webhook, pg_query, ch_query, wait_for
):
    """ATT-004: a human-only commit made with git-ai running is `tracked` with 0 AI lines."""
    remote = bare_remote("acme/alpha")
    dev, repo, _ = _dev_with_base(dev_user, remote, "human")
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    sha_ = dev.commit(repo, "human only", {f"h-{_run()}.txt": _lines(7)})
    dev.push(repo)
    dev.wait_note_server(sha_)
    land(github_webhook, remote, "0" * 40, sha_)
    [row] = _landed(pg_query, wait_for, alpha, sha_)
    assert row["tracking"] == "tracked"
    got = wait_for(
        lambda: facts(ch_query, alpha, sha_),
        timeout=60,
        message="facts of the human-only commit",
    )
    assert got == [("tracked", "human", "", "", 7)]
    assert not [g for g in got if g[1] == "ai"]


def test_I3_untracked_after_grace(
    bare_remote, github_webhook, pg_query, ch_query, wait_for, clock
):
    """ATT-010, ATT-011, ATT-012: no note, so `pending`; after 25 h and a sweep `untracked`, outside M01 (no AI lines)
    and inside M03's denominator as not covered."""
    remote = bare_remote("acme/alpha")
    plain = PlainRepo(remote, _email("nogitai"))
    sha_ = plain.commit({f"plain-{_run()}.txt": _lines(5)})
    plain.push()
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    land(github_webhook, remote, "0" * 40, sha_)
    [row] = _landed(pg_query, wait_for, alpha, sha_)
    assert row["tracking"] == "pending"
    clock.advance(timedelta(hours=25))
    _sweep_now(pg_query, alpha)
    wait_for(
        lambda: commit_row(pg_query, alpha, sha_)["tracking"] == "untracked",
        timeout=90,
        message="the sweep made it untracked",
    )
    got = wait_for(
        lambda: facts(ch_query, alpha, sha_), timeout=60, message="untracked facts"
    )
    assert got == [("untracked", "untracked", "", "", 5)]
    assert not [g for g in got if g[1] == "ai"]  # nothing for M01
    m03 = pg_query(
        "SELECT count(*) FILTER (WHERE tracking IN ('tracked', 'bot')) AS covered, "
        "count(*) FILTER (WHERE tracking IN ('tracked', 'bot', 'untracked')) AS counted "
        "FROM repo_commits WHERE repo_id = %s AND commit_sha = %s",
        (alpha, sha_),
    )[0]
    assert m03 == {"covered": 0, "counted": 1}


def test_I3_bot_commit(
    stack, bare_remote, github_webhook, pg_query, ch_query, wait_for
):
    """ATT-007, ATT-013, ATT-017: a `copilot-swe-agent[bot]` commit with no note is `bot`, all lines AI with that agent;
    a later note flips it to `tracked`."""
    remote = bare_remote("acme/alpha")
    bot = PlainRepo(remote, BOT_EMAIL)
    sha_ = bot.commit({"src/main.rs": _lines(30, f"bot {_run()}")})
    bot.push()
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    land(github_webhook, remote, "0" * 40, sha_)
    _landed(pg_query, wait_for, alpha, sha_)
    wait_for(
        lambda: commit_row(pg_query, alpha, sha_)["tracking"] == "bot",
        timeout=60,
        message="class bot",
    )
    assert wait_for(
        lambda: facts(ch_query, alpha, sha_), timeout=60, message="bot facts"
    ) == [("bot", "ai", "", "github-copilot-agent", 30)]
    upload_note_as_service(stack, sha_, (NOTES / "ai_session.txt").read_text())
    expected = [
        ("tracked", "ai", AI_SESSION_KEY, "claude", 22),
        ("tracked", "human", "", "", 8),
    ]
    wait_for(
        lambda: facts(ch_query, alpha, sha_) == expected,
        timeout=90,
        message=f"facts follow the note: {expected}",
    )
    assert commit_row(pg_query, alpha, sha_)["tracking"] == "tracked"


def test_I3_automation_commit(
    bare_remote, github_webhook, pg_query, ch_query, wait_for, clock
):
    """ATT-006, 09 section 10 D1: a `dependabot[bot]` commit is `automation`: no facts, outside M01 and the M03
    denominator. A control bot commit pushed on top of it proves the attribution pipeline had its turn."""
    remote = bare_remote("acme/alpha")
    automation = PlainRepo(remote, DEPENDABOT_EMAIL)
    sha_ = automation.commit({f"deps-{_run()}.txt": _lines(9)})
    automation.push()
    control = PlainRepo(remote, BOT_EMAIL)
    control_sha = control.commit({f"control-{_run()}.txt": _lines(4)})
    control.push()
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    land(github_webhook, remote, "0" * 40, control_sha)
    _landed(pg_query, wait_for, alpha, sha_, control_sha)
    clock.advance(timedelta(hours=25))
    _sweep_now(pg_query, alpha)
    wait_for(
        lambda: commit_row(pg_query, alpha, sha_)["tracking"] == "automation",
        timeout=90,
        message="class automation",
    )
    # positive signal instead of a sleep: the control commit has facts and no job that names either SHA is open
    wait_for(
        lambda: facts(ch_query, alpha, control_sha),
        timeout=90,
        message="the control commit has facts",
    )
    wait_for(
        lambda: (
            pg_query(
                "SELECT count(*) AS n FROM jobs WHERE status NOT IN ('done', 'failed') "
                "AND (payload::text LIKE %s OR payload::text LIKE %s)",
                (f"%{sha_}%", f"%{control_sha}%"),
            )[0]["n"]
            == 0
        ),
        timeout=90,
        message="no open job names the automation or the control commit",
    )
    assert facts(ch_query, alpha, sha_) == []
    m03 = pg_query(
        "SELECT count(*) AS counted FROM repo_commits WHERE repo_id = %s AND commit_sha = %s "
        "AND tracking IN ('tracked', 'bot', 'untracked')",
        (alpha, sha_),
    )[0]
    assert m03 == {"counted": 0}


def test_I3_local_agent_trailer_not_bot(
    bare_remote, github_webhook, pg_query, wait_for, clock
):
    """ATT-008, 09 section 10 D2: `Co-authored-by: Claude <noreply@anthropic.com>` on a human commit never makes it `bot`."""
    remote = bare_remote("acme/alpha")
    human = PlainRepo(remote, _email("trailer"))
    sha_ = human.commit(
        {f"t-{_run()}.txt": _lines(4)},
        "work\n\nCo-authored-by: Claude <noreply@anthropic.com>\nCo-authored-by: Codex <noreply@openai.com>",
    )
    human.push()
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    land(github_webhook, remote, "0" * 40, sha_)
    [row] = _landed(pg_query, wait_for, alpha, sha_)
    assert row["tracking"] == "pending" and row["bot_identity"] is None
    clock.advance(timedelta(hours=25))
    _sweep_now(pg_query, alpha)
    wait_for(
        lambda: commit_row(pg_query, alpha, sha_)["tracking"] == "untracked",
        timeout=90,
        message="untracked after the grace period",
    )
    final = commit_row(pg_query, alpha, sha_)
    assert final["tracking"] != "bot" and final["bot_identity"] is None


def test_I3_force_push_unlands(
    bare_remote, github_webhook, pg_query, ch_query, wait_for
):
    """ATT-023: forcing `main` back drops B and C: they are un-landed and lose their fact rows, A stays."""
    remote = bare_remote("acme/alpha")
    bot = PlainRepo(remote, BOT_EMAIL)
    tag = _run()
    a = bot.commit({"a.txt": f"a {tag}\n"})
    b = bot.commit({"b.txt": f"b {tag}\n"})
    c = bot.commit({"c.txt": f"c {tag}\n"})
    bot.push()
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    land(github_webhook, remote, "0" * 40, c)
    wait_for(lambda: facts(ch_query, alpha, c), timeout=90, message="C has facts")
    bot.git("reset", "--quiet", "--hard", a)
    b2 = bot.commit({"b2.txt": f"b2 {tag}\n"})
    bot.push(force=True)
    land(github_webhook, remote, c, b2, forced=True)
    wait_for(
        lambda: (r := commit_row(pg_query, alpha, b2)) and r["landed"],
        timeout=90,
        message="B' landed",
    )
    for s in (b, c):
        wait_for(
            lambda s=s: not commit_row(pg_query, alpha, s)["landed"],
            timeout=60,
            message=f"{s} un-landed",
        )
        wait_for(
            lambda s=s: facts(ch_query, alpha, s) == [],
            timeout=60,
            message=f"{s} facts deleted",
        )
    assert commit_row(pg_query, alpha, a)["landed"]


# ---- backfill, identity, comments, production, sync (T26 to T30) --------------------------------------------------


def test_I3_identity_saml(stack, github_webhook, mock_github, pg_query, wait_for):
    """GH-034, GH-035: the org-level SAML provider links alice's GitHub account (`saml`) and her review resolves to her."""
    run = _run()
    base = 600_000 + int(run, 16) % 300_000
    alice = stack.session("alice@acme.example")
    pg_query("DELETE FROM github_accounts WHERE github_user_id = 501")
    assert github_webhook(
        "installation", "created.json", delivery_id=f"i3-{run}-install"
    ).status_code in (200, 202)
    review_id = 7_300_000 + base
    mock_github.add_route(
        "GET",
        f"/repos/acme/alpha/pulls/{base}/commits",
        [{**pr_commit(run, "c1"), "sha": sha(run, "c1")}],
    )
    patch = pr_patch(run, base, "head", "2026-11-20T10:00:00Z")
    patch["pull_request"]["user"] = ALICE
    assert (
        github_webhook(
            "pull_request", "opened.json", patch=patch, delivery_id=f"i3-{run}-pr"
        ).status_code
        == 202
    )
    assert (
        github_webhook(
            "pull_request_review",
            "approved.json",
            patch={
                "review": {
                    "id": review_id,
                    "user": ALICE,
                    "commit_id": sha(run, "head"),
                    "submitted_at": "2026-11-20T10:10:00Z",
                },
                **pr_patch(run, base, "head", "2026-11-20T10:10:00Z"),
            },
            delivery_id=f"i3-{run}-review",
        ).status_code
        == 202
    )
    assert (
        github_webhook(
            "member", "added.json", delivery_id=f"i3-{run}-member"
        ).status_code
        == 202
    )

    def linked():
        rows = pg_query(
            "SELECT person_id::text AS person_id, link_source FROM github_accounts WHERE github_user_id = 501"
        )
        return rows[0] if rows and rows[0]["person_id"] else None

    account = wait_for(linked, timeout=90, message="alice's GitHub account is linked")
    assert account == {"person_id": alice.person_id, "link_source": "saml"}
    resolved = wait_for(
        lambda: pg_query(
            "SELECT p.primary_email FROM pr_reviews r JOIN github_accounts g ON g.github_user_id = r.reviewer_github_user_id "
            "JOIN people p ON p.id = g.person_id WHERE r.github_review_id = %s",
            (review_id,),
        ),
        timeout=60,
        message="the review resolves to a person",
    )
    assert resolved == [{"primary_email": "alice@acme.example"}]


def test_I3_identity_enterprise_fallback(
    stack, github_webhook, mock_github, pg_query, wait_for
):
    """GH-034, GH-042 (enterprise SAML path only): the org-level provider is empty, the enterprise-level one answers:
    the link source is still `saml`.

    The worker needs `GITHUB_ENTERPRISE_SLUG`; `deploy/compose/.env.test` sets the fake value `acme-enterprise` (I3
    defect 1). The org-level route added here is a runtime route that the `mock_github` fixture clears at teardown.
    """
    run = _run()
    alice = stack.session("alice@acme.example")
    pg_query("DELETE FROM github_accounts WHERE github_user_id = 501")
    assert github_webhook(
        "installation", "created.json", delivery_id=f"i3-{run}-install"
    ).status_code in (200, 202)
    mock_github.add_route(
        "POST",
        "/graphql",
        {"data": {"organization": {"samlIdentityProvider": None}}},
        body_contains="organization(login",
    )
    assert (
        github_webhook(
            "member", "added.json", delivery_id=f"i3-{run}-member"
        ).status_code
        == 202
    )

    def asked_enterprise():
        return [
            r
            for r in mock_github.requests()
            if r["path"] == "/graphql"
            and "enterprise(slug" in json.dumps(r.get("body", ""))
        ]

    wait_for(
        asked_enterprise,
        timeout=90,
        message="the worker asked for the enterprise SAML provider (GITHUB_ENTERPRISE_SLUG)",
    )

    def linked():
        rows = pg_query(
            "SELECT person_id::text AS person_id, link_source FROM github_accounts WHERE github_user_id = 501"
        )
        return rows[0] if rows and rows[0]["person_id"] else None

    assert wait_for(
        linked, timeout=90, message="alice linked via the enterprise path"
    ) == {
        "person_id": alice.person_id,
        "link_source": "saml",
    }


def test_I3_comment_on_ai_line(
    dev_user, fake_agent, bare_remote, github_webhook, pg_query, wait_for
):
    """ATT-025, 09 section 10 D4: a review comment on an AI line is `ai` with the session, one on a human line is `human`
    (the rows are `pr_review_comments`, keyed by the GitHub comment id)."""
    remote = bare_remote("acme/alpha")
    dev, repo, _ = _dev_with_base(dev_user, remote, "comment")
    ensure_repo(github_webhook, pg_query, wait_for, 1001)
    number, pr_id, first_comment = new_pr()
    dev.git("checkout", "--quiet", "-b", f"i3-{number}", cwd=repo)
    agent = fake_agent(dev, repo)
    agent.write("src/a.py", _lines(20, "ai"))
    c1 = dev.commit(repo, "ai file")
    time.sleep(1.3)
    dev.human_edit(repo, "src/b.py", _lines(10, "human"))
    c2 = dev.commit(repo, "human file")
    dev.git("push", "--quiet", "origin", "HEAD", cwd=repo)
    dev.git("push", "--quiet", "origin", f"HEAD:refs/pull/{number}/head", cwd=repo)
    for s in (c1, c2):
        dev.wait_note_server(s)
    hand_to_worker(remote.path)
    post_comment(
        github_webhook, "t28_comment_ai.json", first_comment, number, pr_id, c2
    )
    post_comment(
        github_webhook, "t28_comment_human.json", first_comment + 1, number, pr_id, c2
    )
    ai = wait_target(wait_for, pg_query, first_comment, "ai")
    assert (
        ai["target_session_key"] == agent.session_key
        and ai["target_origin_commit"] == c1
    )
    human = wait_target(wait_for, pg_query, first_comment + 1, "human")
    assert human["target_session_key"] is None


def test_I3_production_mark(
    dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
):
    """PRD-003, PRD-009: a successful `production` deployment sets `in_production_at` on the reachable landed commits and
    creates a deployment row that reaches `fact_deployment`."""
    alpha, c1, c2, c3 = history(
        dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
    )
    first, _ = times()
    deployment = deploy(github_webhook, pg_query, wait_for, c2, first)
    _wait_mark_done(pg_query, wait_for, deployment)
    got = marks(pg_query, alpha, [c1, c2, c3])
    assert got[c1] == _when(first) and got[c2] == _when(first) and got[c3] is None
    assert counts(pg_query, deployment) == (2, 12)
    wait_for(
        lambda: (
            int(
                ch_query(
                    "SELECT count() AS n FROM fact_deployment FINAL WHERE deployment_id = {d:UUID}",
                    {"d": deployment},
                )[0]["n"]
            )
            == 1
        ),
        timeout=300,
        interval=5,
        message="the deployment is in fact_deployment",
    )


PAIRS = (
    ("pull_requests", "fact_pr"),
    ("pr_reviews", "fact_pr_review"),
    ("pr_review_comments", "fact_pr_review_comment"),
    ("pushes", "fact_push"),
    ("check_runs", "fact_check_run"),
    ("deployments", "fact_deployment"),
    ("repo_commits", "repo_commits"),
    ("note_sessions", "note_sessions"),
    ("note_ranges", "note_ranges"),
)


def test_I3_facts_sync(github_webhook, pg_query, ch_query, wait_for):
    """FCT-001, FCT-002, FCT-004, FCT-008: after the scenarios above (notes, PRs, pushes, deployments) and one check run
    posted here, one `facts_sync` cycle copies every source table, counted with FINAL, into its ClickHouse table
    (default org). No table may pass at 0 equal to 0: every source table must hold rows."""
    org_id = pg_query(DEFAULT_ORG)[0]["id"]
    run = _run()
    head = sha(run, "check-head")
    check_id = 8_500_000 + int(run, 16) % 400_000
    response = github_webhook(
        "check_run",
        "completed_success.json",
        patch={
            "check_run": {
                "id": check_id,
                "head_sha": head,
                "check_suite": {"id": check_id + 1, "head_sha": head},
            }
        },
        delivery_id=f"i3-{run}-check",
    )
    assert response.status_code == 202, response.text
    wait_for(
        lambda: pg_query(
            "SELECT 1 FROM check_runs WHERE github_check_run_id = %s", (check_id,)
        ),
        timeout=60,
        message="the check run row exists",
    )
    # queue the cycle now (deployment-level job, dedupe `facts_sync` as the schedule does) instead of waiting for the
    # schedule; a cycle that is already queued or running is not duplicated
    pg_query(
        "INSERT INTO jobs (id, org_id, kind, dedupe_key, payload, status, run_after) "
        "VALUES (gen_random_uuid(), NULL, 'facts_sync', 'facts_sync', '{}'::jsonb, 'queued', now()) "
        "ON CONFLICT DO NOTHING"
    )
    seen = {}

    def matches():
        ok = True
        for source, target in PAIRS:
            pg = pg_query(
                f"SELECT count(*) AS n FROM {source} WHERE org_id = %s", (org_id,)
            )[0]["n"]
            ch = int(
                ch_query(
                    f"SELECT count() AS n FROM {target} FINAL WHERE org_id = {{o:UUID}}",
                    {"o": org_id},
                )[0]["n"]
            )
            seen[source] = (pg, ch)
            ok = ok and pg == ch
        return ok

    # poll here (not with `wait_for`) so a failure names the tables that differ; the budget stays under the 300 s
    # pytest timeout and covers two `facts_sync` cycles (120 s each)
    deadline = time.monotonic() + 270
    while not matches() and time.monotonic() < deadline:
        time.sleep(5)
    differ = {k: v for k, v in seen.items() if v[0] != v[1]}
    assert not differ, f"Postgres and ClickHouse counts differ (pg, ch): {differ}"
    empty = [source for source, (pg, _) in seen.items() if pg == 0]
    assert not empty, (
        f"source tables with no rows, so nothing was proven: {empty} {seen}"
    )


# The backfill test deletes PR and deployment rows from Postgres by SQL, and `facts_sync` does not propagate such
# deletes (T30 hand-off: deleted rows stay in ClickHouse). It therefore runs after `test_I3_facts_sync`.


def test_I3_backfill_equals_webhooks(github_webhook, mock_github, pg_query, wait_for):
    """GH-024, GH-026: the same PRs as webhook replays and as a fresh `github_backfill` (rows deleted by SQL in
    between, no stack restart) give identical rows. This is T26's scenario, run here as the checkpoint's own test."""
    test_T26_equivalence.test_T26_backfill_equals_webhooks(
        github_webhook, mock_github, pg_query, wait_for
    )


def test_I3_fresh_install_backfills_every_repo(
    bare_remote, github_webhook, pg_query, wait_for, clock
):
    """GH-025: an installation event gives a finished backfill for alpha, beta and gamma. This is T26's scenario,
    run here as the checkpoint's own test."""
    test_T26_equivalence.test_T26_fresh_install_backfills_every_repo(
        bare_remote, github_webhook, pg_query, wait_for, clock
    )


# ---- fork alias, coverage, clients (T23, T31) ---------------------------------------------------------------------


def test_I3_fork_alias(stack, dev_user, github_webhook, pg_query, ch_query, wait_for):
    """GH-013, GH-014: git-ai events whose `repo_url` is a personal fork of `acme/alpha` resolve to alpha."""
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    wait_for(
        lambda: pg_query(
            "SELECT 1 FROM repo_aliases WHERE repo_id = %s AND url_key = 'https://github.com/alice/alpha' AND source = 'fork'",
            (alpha,),
        ),
        timeout=120,
        message="the fork alias of alpha exists (repo_sync)",
    )
    dev = dev_user(_email("forker"))
    commit_sha = hashlib.sha1(f"i3-fork-{_run()}".encode()).hexdigest()
    response = _upload_metrics(
        stack,
        dev,
        [
            _committed_event(
                commit_sha, "https://github.com/alice/alpha", f"Fork <{dev.email}>"
            )
        ],
    )
    assert response.status_code == 200, response.text
    rows = wait_for(
        lambda: ch_query(
            "SELECT repo_id, repo_url FROM fact_committed FINAL WHERE commit_sha = {s:String} AND tool = 'all'",
            {"s": commit_sha},
        ),
        timeout=60,
        message="the event reached fact_committed",
    )
    assert [(r["repo_id"], r["repo_url"]) for r in rows] == [
        (alpha, "https://github.com/alice/alpha")
    ]


def test_I3_coverage_api(
    stack, dev_user, bare_remote, github_webhook, pg_query, wait_for, clock
):
    """ATT-027, ATT-028, ATT-029, MET-010: one history on `acme/alpha` with a tracked commit, a bot commit, a plain commit
    (untracked after the grace period), a dependabot commit and a clean merge commit: `GET /v1/coverage` counts
    tracked 2 (with the base commit), bot 1, untracked 2, leaves automation and the merge commit out, and a member or manager gets no person
    rows while `per_person_views=false`."""
    remote = bare_remote("acme/alpha")
    dev, repo, base = _dev_with_base(dev_user, remote, "cov")
    tracked = dev.commit(repo, "tracked", {f"cov-{_run()}.txt": _lines(4)})
    dev.push(repo)
    dev.wait_note_server(tracked)
    hand_to_worker(remote.path)
    bot = PlainRepo(remote, BOT_EMAIL)
    bot_sha = bot.commit({f"bot-{_run()}.txt": _lines(6)})
    bot.push()
    automation = PlainRepo(remote, DEPENDABOT_EMAIL)
    automation_sha = automation.commit({f"deps-{_run()}.txt": _lines(2)})
    automation.push()
    plain = PlainRepo(remote, _email("nogitai"))
    plain_sha = plain.commit({f"plain-{_run()}.txt": _lines(5)})
    plain.git("checkout", "--quiet", "-b", "side")
    side = plain.commit({f"side-{_run()}.txt": _lines(1)})
    plain.git("checkout", "--quiet", "main")
    plain.git("merge", "--quiet", "--no-ff", "-m", "merge side", "side")
    merge = plain.git("rev-parse", "HEAD")
    plain.push()
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    land(github_webhook, remote, "0" * 40, merge)
    shas = (tracked, bot_sha, automation_sha, plain_sha, side, merge)
    _landed(pg_query, wait_for, alpha, base, *shas)
    clock.advance(timedelta(hours=25))
    _sweep_now(pg_query, alpha)
    wait_for(
        lambda: (
            [commit_row(pg_query, alpha, s)["tracking"] for s in (plain_sha, side)]
            == ["untracked", "untracked"]
        ),
        timeout=90,
        message="the sweep made the plain commits untracked",
    )
    classes = {s: commit_row(pg_query, alpha, s)["tracking"] for s in shas}
    assert classes == {
        tracked: "tracked",
        bot_sha: "bot",
        automation_sha: "automation",
        plain_sha: "untracked",
        side: "untracked",
        merge: "merge",
    }, classes

    # The window holds the base commit too. When `acme/alpha` already has a landed tip from an earlier test (a whole run),
    # the scan lands the history with each commit's own time instead of the push time, so the base commit (made first)
    # can be landed before the six commits below; a window over those alone would drop it.
    window = pg_query(
        "SELECT min(landed_at) AS first, max(landed_at) AS last FROM repo_commits "
        "WHERE repo_id = %s AND commit_sha = ANY(%s)",
        (alpha, [base, *shas]),
    )[0]
    first = quote(window["first"].isoformat(), safe="")
    last = quote((window["last"] + timedelta(milliseconds=1)).isoformat(), safe="")
    # the advanced clock is past the web session lifetime: sign in again
    admin = stack.session(_email("covadmin"), role="admin")

    def coverage():
        response = admin.get(f"/v1/coverage?scope=repo&from={first}&to={last}")
        assert response.status_code == 200, response.text
        found = [r for r in response.json() if r["id"] == alpha]
        return found[0] if found else None

    got = wait_for(coverage, timeout=30, message="the alpha coverage row")
    # the developer's empty base commit is tracked too; automation and the clean merge commit are in no count;
    # coverage = (tracked + bot) / (tracked + bot + untracked) = 3 / 5
    assert (got["tracked"], got["bot"], got["untracked"], got["pending"]) == (
        2,
        1,
        2,
        0,
    ), got
    assert got["coverage"] == 0.6
    org_rows = admin.get(f"/v1/coverage?scope=org&from={first}&to={last}")
    assert org_rows.status_code == 200 and org_rows.json()[0]["scope"] == "org"

    for role in ("member", "manager"):
        viewer = stack.session(_email(f"cov{role}"), role=role)
        refused = viewer.get(f"/v1/coverage?scope=person&person_id={admin.person_id}")
        assert refused.status_code == 403, (role, refused.status_code, refused.text)
        assert refused.json()["error"]["code"] == "per_person_disabled"
        for scope in ("org", "team", "repo"):
            response = viewer.get(f"/v1/coverage?scope={scope}&from={first}&to={last}")
            assert response.status_code == 200, (role, scope, response.text)
            body = response.json()
            assert isinstance(body, list), (role, scope, body)
            assert all(r["scope"] != "person" for r in body), (role, scope)
            if scope == "org":
                assert [r["scope"] for r in body] == ["org"], (role, body)
            if scope == "repo":
                # repo coverage is not person data: the viewer sees the same alpha row as the admin
                [seen] = [r for r in body if r["id"] == alpha]
                assert (seen["tracked"], seen["bot"], seen["untracked"]) == (2, 1, 2)
            # scope=team may be empty by design: the stack has no teams (nothing is shown below `min_team_size`)


def test_I3_clients_by_os(stack, dev_user, pg_query, wait_for):
    """ATT-030, 09 section 10 F6: `GET /v1/clients` groups installs by `os`; a member or manager sees no person
    identifiers while `per_person_views=false`."""
    alice = dev_user(_email("clients"))
    install_id = f"i3-{_run()}"
    beat = {
        "version": 1,
        "install_id": install_id,
        "git_ai_version": "1.7.7",
        "events": [
            {
                "id": str(uuid.uuid4()),
                "kind": "heartbeat",
                "timestamp": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
                "level": "info",
                "message": "alive",
                "fields": {"uptime_seconds": 60, "os": "linux", "arch": "x86_64"},
            }
        ],
    }
    from test_T21_cas_bundles import _auth

    response = stack.client.post(
        f"{stack.base_url}/worker/logs/upload",
        headers={
            **_auth(alice),
            "X-Distinct-ID": install_id,
            "User-Agent": "git-ai/1.7.7",
        },
        json=beat,
    )
    assert response.status_code == 200, response.text
    wait_for(
        lambda: (
            pg_query(
                "SELECT os FROM client_installs WHERE install_id = %s", (install_id,)
            )
            == [{"os": "linux"}]
        ),
        timeout=30,
        message="the heartbeat set the OS of the install",
    )
    expected = pg_query("SELECT count(*) AS n FROM client_installs WHERE os = 'linux'")[
        0
    ]["n"]
    admin = dev_user(_email("clientadmin"), role="admin")
    body = admin.session.get("/v1/clients?group_by=os").json()
    assert body["group_by"] == "os"
    linux = [r for r in body["rows"] if r["key"] == "linux"]
    assert len(linux) == 1 and linux[0]["installs"] == expected
    admin_person = admin.session.get("/v1/session").json()["person_id"]
    for role in ("member", "manager"):
        viewer = dev_user(_email(f"cl{role}"), role=role)
        grouped = viewer.session.get("/v1/clients?group_by=os")
        assert grouped.status_code == 200, (role, grouped.text)
        grouped_rows = grouped.json()["rows"]
        mine = [r for r in grouped_rows if r["key"] == "linux"]
        assert len(mine) == 1 and mine[0]["installs"] == expected, (role, grouped_rows)
        text = grouped.text
        assert (
            "person" not in text and alice.email not in text and install_id not in text
        )
        refused = viewer.session.get(f"/v1/clients?person_id={admin_person}")
        assert refused.status_code == 403, (role, refused.status_code, refused.text)


# ---- audits -------------------------------------------------------------------------------------------------------


OWNED_KINDS = (
    "webhook_dispatch",
    "repo_sync",
    "landed_scan",
    "attribution_fact",
    "note_arrived",
    "sweep",
    "pr_upsert",
    "review_upsert",
    "review_comment_upsert",
    "check_upsert",
    "push_record",
    "deployment_upsert",
    "github_backfill",
    "identity_sync",
    "comment_attribution",
    "production_mark",
    "facts_sync",
)


def test_I3_job_audit(pg_query, clock):
    """Step 2: no job of a kind owned by T22 to T31 failed with "not implemented" while the scenarios ran. The audit must
    have something to audit: the jobs table holds finished jobs of the I3 kinds from the scenarios above. The same
    test checks that no test left the server clock moved. Isolation of the rest: the `clock` and `mock_github` fixtures
    reset the clock and clear the runtime routes (and the request log) after every test, and every I3 test that adds a
    route or moves time uses those fixtures."""
    done = {
        r["kind"]
        for r in pg_query("SELECT DISTINCT kind FROM jobs WHERE status = 'done'")
    }
    needed = {
        "repo_sync",
        "landed_scan",
        "attribution_fact",
        "sweep",
        "pr_upsert",
        "production_mark",
        "comment_attribution",
        "identity_sync",
        "facts_sync",
    }
    assert needed <= done, f"scenarios did not run before the audit: {needed - done}"
    rows = pg_query(
        "SELECT kind, count(*) AS n FROM jobs WHERE status = 'failed' AND last_error LIKE '%%not implemented%%' GROUP BY kind"
    )
    assert [r for r in rows if r["kind"] in OWNED_KINDS] == [], rows
    assert abs((clock.now() - datetime.now(UTC)).total_seconds()) < 600, (
        "a test left the server clock moved"
    )


def test_I3_route_audit(stack):
    """Step 2: no route of T22, T27 or T31 answers 501, 5xx or 405 (the audit table is I1's `tools/route_audit.py`)."""
    spec = importlib.util.spec_from_file_location(
        "i3_route_audit", Path(__file__).parent / "tools" / "route_audit.py"
    )
    route_audit = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(route_audit)
    owners = {"T22", "T27", "T31"}
    rows = [
        r
        for r in route_audit.audit(stack.base_url, "/certs/rootCA.pem")
        if r["owner"] in owners
    ]
    assert {r["owner"] for r in rows} == owners, (
        "the audit table lost routes of T22, T27 or T31"
    )
    print(
        "\n".join(
            f"  {r['status']:>3} {r['owner']} {r['method']} {r['path']}" for r in rows
        )
    )
    bad = [r for r in rows if r["status"] in (0, 404, 405, 501) or r["status"] >= 500]
    assert not bad, bad

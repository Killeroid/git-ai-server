"""T28 e2e: review comments get the origin of the commented line (ATT-025, ATT-026).

A branch with an AI-written file and a hand-written file is pushed to `acme/alpha` (the branch and `refs/pull/<n>/head`);
review-comment deliveries for it become `pr_review_comments` rows, and the `comment_attribution` job blames the line.
Each test uses its own PR number, comment ids and delivery ids, and reads only those.
"""

import os
import subprocess
import tempfile
import time
from datetime import timedelta
from pathlib import Path
from uuid import uuid4

WORKER_UID = 10001
NOTES = Path("/fixtures/notes")
AI_SESSION_KEY = (
    "s_c9883b05a2487d"  # the session of tests/fixtures/notes/ai_session.txt
)
HOOK = "pull_request_review_comment"


def _email(label):
    return f"{label}-{uuid4().hex[:8]}@acme.test"


def _lines(n, prefix="line"):
    return "".join(f"{prefix} {i + 1}\n" for i in range(n))


def hand_to_worker(path):
    """chown a remote to the worker's uid (its git refuses a root-owned `file://` remote, T23 hand-off)."""
    os.chown(path, WORKER_UID, WORKER_UID)
    for root, dirs, files in os.walk(path):
        for name in dirs + files:
            os.chown(os.path.join(root, name), WORKER_UID, WORKER_UID)


def ensure_repo(github_webhook, pg_query, wait_for, external_id=1001):
    def active():
        rows = pg_query(
            "SELECT id::text AS id FROM repos WHERE provider = 'github' AND external_id = %s AND active",
            (str(external_id),),
        )
        return rows[0]["id"] if rows else None

    if active() is None:
        assert github_webhook("installation", "created.json").status_code in (200, 202)
    return wait_for(active, timeout=60, message=f"repo {external_id} installed")


def new_pr():
    run = uuid4().int
    number = 200_000 + run % 700_000
    return number, 8_000_000 + number, 6_300_000 + (run >> 20) % 100_000 * 10


def post_comment(github_webhook, fixture, comment_id, number, pr_id, head, **comment):
    """Deliver a `t28_comment_*.json` fixture for the PR `number` whose head is `head`."""
    patch = {
        "comment": {
            "id": comment_id,
            "node_id": f"PRRC_{comment_id}",
            "commit_id": head,
            "original_commit_id": head,
            **comment,
        },
        "pull_request": {
            "number": number,
            "id": pr_id,
            "head": {"sha": head},
            "base": {"sha": head},
        },
    }
    response = github_webhook(
        HOOK, fixture, patch=patch, delivery_id=f"t28-{uuid4().hex}"
    )
    assert response.status_code == 202, response.text


def target(pg_query, comment_id):
    rows = pg_query(
        "SELECT target_kind, target_session_key, target_origin_commit FROM pr_review_comments "
        "WHERE github_comment_id = %s",
        (comment_id,),
    )
    return rows[0] if rows and rows[0]["target_kind"] is not None else None


def wait_target(wait_for, pg_query, comment_id, kind):
    return wait_for(
        lambda: (t := target(pg_query, comment_id)) and t["target_kind"] == kind and t,
        timeout=90,
        message=f"comment {comment_id} is {kind}",
    )


def test_T28_ai_human_unknown(
    dev_user, fake_agent, bare_remote, github_webhook, pg_query, wait_for
):
    """AI line, human line, outdated comment on an AI line, file-level comment: `ai`, `human`, `ai`, `unknown`."""
    remote = bare_remote("acme/alpha")
    alice = dev_user(_email("alice"))
    repo = alice.clone(remote)
    alice.git("commit", "--quiet", "--allow-empty", "-m", "base", cwd=repo)
    alice.push(repo)
    hand_to_worker(remote.path)
    alice.git("config", "--global", "--add", "safe.directory", "*", cwd=repo)
    ensure_repo(github_webhook, pg_query, wait_for)

    number, pr_id, first_comment = new_pr()
    alice.git("checkout", "--quiet", "-b", f"t28-{number}", cwd=repo)
    agent = fake_agent(alice, repo)
    agent.write("src/a.py", _lines(20, "ai"))
    c1 = alice.commit(repo, "ai file")
    # a known_human checkpoint within 1 s of an AI checkpoint is dropped (TS20 item 3)
    time.sleep(1.3)
    alice.human_edit(repo, "src/b.py", _lines(10, "human"))
    c2 = alice.commit(repo, "human file")
    alice.git("push", "--quiet", "origin", "HEAD", cwd=repo)
    alice.git("push", "--quiet", "origin", f"HEAD:refs/pull/{number}/head", cwd=repo)
    for sha in (c1, c2):
        alice.wait_note_server(sha)
    hand_to_worker(remote.path)

    ids = {
        name: first_comment + i
        for i, name in enumerate(("ai", "human", "outdated", "file"))
    }
    post_comment(github_webhook, "t28_comment_ai.json", ids["ai"], number, pr_id, c2)
    post_comment(
        github_webhook, "t28_comment_human.json", ids["human"], number, pr_id, c2
    )
    post_comment(
        github_webhook,
        "t28_comment_outdated.json",
        ids["outdated"],
        number,
        pr_id,
        c2,
        original_commit_id=c1,
    )
    post_comment(
        github_webhook, "t28_comment_file_level.json", ids["file"], number, pr_id, c2
    )

    ai = wait_target(wait_for, pg_query, ids["ai"], "ai")
    assert ai["target_session_key"] == agent.session_key
    assert ai["target_origin_commit"] == c1
    human = wait_target(wait_for, pg_query, ids["human"], "human")
    assert human["target_session_key"] is None
    assert human["target_origin_commit"] == c2
    outdated = wait_target(wait_for, pg_query, ids["outdated"], "ai")
    assert outdated["target_session_key"] == agent.session_key
    assert outdated["target_origin_commit"] == c1
    file_level = wait_target(wait_for, pg_query, ids["file"], "unknown")
    assert file_level["target_origin_commit"] is None
    assert file_level["target_session_key"] is None

    counts = {
        r["target_kind"]: r["n"]
        for r in pg_query(
            "SELECT target_kind, count(*) AS n FROM pr_review_comments WHERE github_comment_id = ANY(%s) GROUP BY 1",
            (list(ids.values()),),
        )
    }
    assert counts == {"ai": 2, "human": 1, "unknown": 1}, counts


def test_T28_untracked_then_ai(
    stack, bare_remote, github_webhook, pg_query, wait_for, clock
):
    """A commit with no note yet: the comment is `untracked`; once the note arrives and 4 h pass it becomes `ai`."""
    remote = bare_remote("acme/alpha")
    author = _email("late")
    work = Path(tempfile.mkdtemp(prefix="t28-plain-"))
    config = Path(tempfile.mkdtemp(prefix="t28-gitconfig-")) / "config"
    config.write_text("[safe]\n\tdirectory = *\n")
    env = {
        "PATH": os.environ["PATH"],
        "HOME": str(work),
        "GIT_CONFIG_GLOBAL": str(config),
        "GIT_CONFIG_NOSYSTEM": "1",
        "GIT_AUTHOR_NAME": "T28",
        "GIT_AUTHOR_EMAIL": author,
        "GIT_COMMITTER_NAME": "T28",
        "GIT_COMMITTER_EMAIL": author,
    }

    def git(*args, cwd=work):
        result = subprocess.run(
            ["git", "-c", "init.defaultBranch=main", *args],
            cwd=cwd,
            env=env,
            check=True,
            capture_output=True,
            text=True,
        )
        return result.stdout.strip()

    git("clone", "--quiet", str(remote.path), str(work / "w"), cwd="/")
    clone = work / "w"
    (clone / "src").mkdir()
    (clone / "src" / "main.rs").write_text(_lines(30, f"late {uuid4().hex[:6]}"))
    git("add", "-A", cwd=clone)
    git("commit", "--quiet", "-m", "no note yet", cwd=clone)
    sha = git("rev-parse", "HEAD", cwd=clone)
    git("push", "--quiet", "origin", "HEAD:refs/heads/main", cwd=clone)
    alpha = ensure_repo(github_webhook, pg_query, wait_for)
    hand_to_worker(remote.path)
    # the server accepts a note only for a commit of a known repository: land the commit first (no note, so `pending`)
    response = github_webhook(
        "push",
        "alpha_main.json",
        patch={
            "before": "0" * 40,
            "after": sha,
            "forced": False,
            "commits": [],
            "head_commit": {"id": sha},
        },
        delivery_id=f"t28-{uuid4().hex}",
    )
    assert response.status_code == 202, response.text
    wait_for(
        lambda: pg_query(
            "SELECT 1 FROM repo_commits WHERE repo_id = %s AND commit_sha = %s",
            (alpha, sha),
        ),
        timeout=90,
        message="the commit is known to the server",
    )

    number, pr_id, comment_id = new_pr()
    created = (clock.now() - timedelta(hours=1)).strftime("%Y-%m-%dT%H:%M:%SZ")
    post_comment(
        github_webhook,
        "t28_comment_ai.json",
        comment_id,
        number,
        pr_id,
        sha,
        path="src/main.rs",
        line=3,
        original_line=3,
        created_at=created,
        updated_at=created,
    )
    first = wait_target(wait_for, pg_query, comment_id, "untracked")
    assert first["target_origin_commit"] == sha

    response = stack.post(
        "/worker/notes/upload",
        headers={"X-API-Key": os.environ["GITAI_SERVICE_API_KEY"]},
        json={
            "entries": [
                {
                    "commit_sha": sha,
                    "content": (NOTES / "ai_session.txt").read_text(),
                }
            ]
        },
    )
    assert response.status_code == 200, response.text
    assert response.json()["success_count"] == 1, response.text
    clock.advance(timedelta(hours=4, minutes=5))
    final = wait_target(wait_for, pg_query, comment_id, "ai")
    assert final["target_session_key"] == AI_SESSION_KEY
    assert final["target_origin_commit"] == sha


def test_T28_idempotent(
    dev_user, fake_agent, bare_remote, github_webhook, pg_query, wait_for
):
    """Running the job again for an attributed comment leaves the same values."""
    remote = bare_remote("acme/alpha")
    alice = dev_user(_email("idem"))
    repo = alice.clone(remote)
    alice.git("commit", "--quiet", "--allow-empty", "-m", "base", cwd=repo)
    alice.push(repo)
    hand_to_worker(remote.path)
    alice.git("config", "--global", "--add", "safe.directory", "*", cwd=repo)
    ensure_repo(github_webhook, pg_query, wait_for)

    number, pr_id, comment_id = new_pr()
    alice.git("checkout", "--quiet", "-b", f"t28-{number}", cwd=repo)
    agent = fake_agent(alice, repo)
    agent.write("src/a.py", _lines(20, "ai"))
    sha = alice.commit(repo, "ai file")
    alice.git("push", "--quiet", "origin", "HEAD", cwd=repo)
    alice.wait_note_server(sha)
    hand_to_worker(remote.path)

    post_comment(github_webhook, "t28_comment_ai.json", comment_id, number, pr_id, sha)
    before = wait_target(wait_for, pg_query, comment_id, "ai")
    assert before["target_session_key"] == agent.session_key

    pg_query(
        "INSERT INTO jobs (id, org_id, kind, dedupe_key, payload, status, run_after) "
        "SELECT gen_random_uuid(), org_id, 'comment_attribution', %s, jsonb_build_object('comment_id', github_comment_id), "
        "'queued', now() FROM pr_review_comments WHERE github_comment_id = %s",
        (f"cattr:{comment_id}:t28-rerun-{uuid4().hex[:6]}", comment_id),
    )
    wait_for(
        lambda: pg_query(
            "SELECT 1 FROM jobs WHERE kind = 'comment_attribution' AND dedupe_key LIKE %s AND status = 'done'",
            (f"cattr:{comment_id}:t28-rerun-%",),
        ),
        timeout=60,
        message="the second run finished",
    )
    assert target(pg_query, comment_id) == before

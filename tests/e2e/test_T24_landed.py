"""T24 e2e: landed scan, commit classes and attribution facts through the full stack (the 06 M4 acceptance scenarios).

Implements ATT-001, ATT-004, ATT-005, ATT-007, ATT-011, ATT-013, ATT-017, ATT-018, ATT-022, ATT-023, REC-019. The
stack is shared with other tests and runs: every test makes its own commits and reads only those, except the alpha
scenario, whose repo-wide totals hold because each run's force-pushed history un-lands the previous run's commits.
Remotes are bare repos under /remotes that the worker fetches as `file:///remotes/{full_name}.git`; they are handed to
the worker's uid before each webhook (the worker's git refuses repos it does not own, T23 hand-off).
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
FACT_JOBS = ("landed_scan", "attribution_fact", "note_arrived", "sweep")


def _email(label):
    return f"{label}-{uuid4().hex[:8]}@acme.test"


def _lines(n, prefix="line"):
    return "".join(f"{prefix} {i + 1}\n" for i in range(n))


def hand_to_worker(path):
    """chown a remote to the worker's uid (the gitops runner sets GIT_CONFIG_NOSYSTEM=1, so the image's
    safe.directory does not apply and git refuses a root-owned `file://` remote)."""
    os.chown(path, WORKER_UID, WORKER_UID)
    for root, dirs, files in os.walk(path):
        for name in dirs + files:
            os.chown(os.path.join(root, name), WORKER_UID, WORKER_UID)


class PlainRepo:
    """A clone of a remote driven by plain git only: a developer without git-ai, or a bot."""

    def __init__(self, remote, author):
        self.dir = Path(tempfile.mkdtemp(prefix="t24-plain-"))
        self.author = author
        # the remote belongs to the worker's uid after `hand_to_worker`; the local transport drops `-c` settings, so
        # safe.directory must come from a global config file
        self.config = Path(tempfile.mkdtemp(prefix="t24-gitconfig-")) / "config"
        self.config.write_text("[safe]\n\tdirectory = *\n")
        self.git("clone", "--quiet", str(remote.path), str(self.dir), cwd="/")

    def git(self, *args, cwd=None):
        env = {
            "PATH": os.environ["PATH"],
            "HOME": str(self.dir),
            "GIT_CONFIG_GLOBAL": str(self.config),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "T24",
            "GIT_AUTHOR_EMAIL": self.author,
            "GIT_COMMITTER_NAME": "T24",
            "GIT_COMMITTER_EMAIL": self.author,
        }
        result = subprocess.run(
            ["git", "-c", "init.defaultBranch=main", *args],
            cwd=cwd or self.dir,
            env=env,
            check=True,
            capture_output=True,
            text=True,
        )
        return result.stdout.strip()

    def commit(self, files, message="work"):
        for rel, content in files.items():
            path = self.dir / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        self.git("add", "-A")
        self.git("commit", "--quiet", "--allow-empty", "-m", message)
        return self.git("rev-parse", "HEAD")

    def push(self, force=False):
        self.git(
            "push",
            "--quiet",
            *(["--force"] if force else []),
            "origin",
            "HEAD:refs/heads/main",
        )


def ensure_repo(github_webhook, pg_query, wait_for, external_id):
    """The id of the installed repo (`installation/created.json` holds alpha 1001, beta 1002, gamma 1003)."""

    def active():
        rows = pg_query(
            "SELECT id::text AS id FROM repos WHERE provider = 'github' AND external_id = %s AND active",
            (str(external_id),),
        )
        return rows[0]["id"] if rows else None

    if active() is None:
        assert github_webhook("installation", "created.json").status_code in (200, 202)
    return wait_for(active, timeout=60, message=f"repo {external_id} installed")


def land(github_webhook, remote, before, after, forced=False, repository=None):
    """Replay `push/alpha_main.json` with the real before and after (and another repository when given)."""
    hand_to_worker(remote.path)
    patch = {
        "before": before,
        "after": after,
        "forced": forced,
        "commits": [],
        "head_commit": {"id": after},
    }
    if repository is not None:
        patch["repository"] = repository
    response = github_webhook(
        "push", "alpha_main.json", patch=patch, delivery_id=f"t24-{uuid4().hex}"
    )
    assert response.status_code == 202, response.text


def commit_row(pg_query, repo_id, sha):
    rows = pg_query(
        "SELECT landed, tracking, tracking_source, bot_identity FROM repo_commits WHERE repo_id = %s AND commit_sha = %s",
        (repo_id, sha),
    )
    return rows[0] if rows else None


def facts(ch_query, repo_id, sha):
    """`(commit_class, origin_kind, session_key, agent, lines)` of a commit, sorted."""
    rows = ch_query(
        "SELECT commit_class, origin_kind, session_key, agent, lines FROM fact_landed_attribution FINAL "
        "WHERE repo_id = {repo:UUID} AND commit_sha = {sha:String} ORDER BY origin_kind, session_key",
        {"repo": repo_id, "sha": sha},
    )
    return [
        (
            r["commit_class"],
            r["origin_kind"],
            r["session_key"],
            r["agent"],
            int(r["lines"]),
        )
        for r in rows
    ]


def upload_note_as_service(stack, sha, content):
    """`POST /worker/notes/upload` with the worker's service key (`notes:reconcile`: stored as `server_reconcile`)."""
    response = stack.post(
        "/worker/notes/upload",
        headers={"X-API-Key": os.environ["GITAI_SERVICE_API_KEY"]},
        json={"entries": [{"commit_sha": sha, "content": content}]},
    )
    assert response.status_code == 200, response.text
    assert response.json()["success_count"] == 1, response.text


def test_T24_merge_commit_repo(
    stack,
    dev_user,
    fake_agent,
    bare_remote,
    github_webhook,
    pg_query,
    ch_query,
    wait_for,
):
    """06 M4: three commits with AI lines 5, 3, 0 and human lines 2, 0, 4, merged with `git merge --no-ff`: every commit
    lands, the merge commit is `merge`, facts are exactly (tracked, ai, 8) and (tracked, human, 6), coverage 100%
    (ATT-001, ATT-005, ATT-022)."""
    remote = bare_remote("acme/alpha")
    alice = dev_user(_email("alice"))
    repo = alice.clone(remote)
    alice.git("commit", "--quiet", "--allow-empty", "-m", "base", cwd=repo)
    base = alice.git("rev-parse", "HEAD", cwd=repo).stdout.strip()
    alice.push(repo)
    hand_to_worker(remote.path)
    # alice pushes again to the remote now owned by the worker's uid
    alice.git("config", "--global", "--add", "safe.directory", "*", cwd=repo)
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)

    alice.git("checkout", "--quiet", "-b", "feature", cwd=repo)
    agent = fake_agent(alice, repo)
    agent.write("src/a1.py", _lines(5, "ai"))
    # TS20 item 3: a known_human checkpoint within 1 s of an AI checkpoint is dropped; the client needs real time here
    time.sleep(1.3)
    alice.human_edit(repo, "src/h1.txt", _lines(2, "human"))
    c1 = alice.commit(repo, "c1")
    agent.write("src/a2.py", _lines(3, "ai"))
    c2 = alice.commit(repo, "c2")
    time.sleep(1.3)
    alice.human_edit(repo, "src/h3.txt", _lines(4, "human"))
    c3 = alice.commit(repo, "c3")
    alice.git("checkout", "--quiet", "main", cwd=repo)
    alice.git("merge", "--quiet", "--no-ff", "-m", "merge feature", "feature", cwd=repo)
    merge = alice.git("rev-parse", "HEAD", cwd=repo).stdout.strip()
    alice.push(repo)
    for sha in (c1, c2, c3):
        alice.wait_note_server(sha)

    land(github_webhook, remote, base, merge)

    def landed():
        rows = [commit_row(pg_query, alpha, sha) for sha in (c1, c2, c3, merge)]
        return rows if all(r is not None and r["landed"] for r in rows) else None

    rows = wait_for(
        landed, timeout=90, message="the 3 commits and the merge commit landed"
    )
    assert [r["tracking"] for r in rows] == ["tracked", "tracked", "tracked", "merge"]

    expected = [("tracked", "ai", 8), ("tracked", "human", 6)]

    def totals():
        got = [
            (r["commit_class"], r["origin_kind"], int(r["lines"]))
            for r in ch_query(
                "SELECT commit_class, origin_kind, sum(lines) AS lines FROM fact_landed_attribution FINAL "
                "WHERE repo_id = {repo:UUID} GROUP BY commit_class, origin_kind ORDER BY commit_class, origin_kind",
                {"repo": alpha},
            )
        ]
        return got if got == expected else None

    wait_for(totals, timeout=120, message=f"alpha facts are exactly {expected}")
    assert facts(ch_query, alpha, merge) == []
    # 07 M03 from repo_commits: (tracked + bot) / (tracked + bot + untracked) over landed commits
    counts = pg_query(
        "SELECT count(*) FILTER (WHERE tracking IN ('tracked', 'bot')) AS covered, "
        "count(*) FILTER (WHERE tracking IN ('tracked', 'bot', 'untracked')) AS counted "
        "FROM repo_commits WHERE repo_id = %s AND landed",
        (alpha,),
    )[0]
    assert counts["counted"] > 0 and counts["covered"] == counts["counted"], counts


def test_T24_human_only_commit(
    dev_user, bare_remote, github_webhook, pg_query, ch_query, wait_for
):
    """A commit made with git-ai running but no agent is `tracked` with 0 AI lines, never `untracked` (ATT-004)."""
    remote = bare_remote("acme/alpha")
    dev = dev_user(_email("hana"))
    repo = dev.clone(remote)
    sha = dev.commit(repo, "human only", {"notes.txt": _lines(7)})
    dev.push(repo)
    dev.wait_note_server(sha)
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    land(github_webhook, remote, "0" * 40, sha)
    row = wait_for(
        lambda: (r := commit_row(pg_query, alpha, sha)) and r["landed"] and r,
        timeout=90,
        message="the human-only commit landed",
    )
    assert (row["tracking"], row["tracking_source"]) == ("tracked", "client")
    got = wait_for(
        lambda: facts(ch_query, alpha, sha),
        timeout=60,
        message="facts for the human-only commit",
    )
    assert got == [("tracked", "human", "", "", 7)]


def test_T24_untracked_without_gitai(
    bare_remote, github_webhook, pg_query, ch_query, wait_for, clock
):
    """A developer without git-ai: `pending`, then `untracked` after the 24 h grace period (ATT-010, ATT-011, ATT-018)."""
    remote = bare_remote("acme/alpha")
    plain = PlainRepo(remote, _email("nogitai"))
    sha = plain.commit({"plain.txt": _lines(5)})
    plain.push()
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    land(github_webhook, remote, "0" * 40, sha)
    row = wait_for(
        lambda: (r := commit_row(pg_query, alpha, sha)) and r["landed"] and r,
        timeout=90,
        message="the commit landed",
    )
    assert row["tracking"] == "pending"
    clock.advance(timedelta(hours=25))
    # trigger the sweep of the repo's org now (the schedule would run it within 15 minutes)
    pg_query(
        "INSERT INTO jobs (id, org_id, kind, dedupe_key, payload, status, run_after) "
        "SELECT gen_random_uuid(), org_id, 'sweep', 'sweep', '{}'::jsonb, 'queued', now() FROM repos WHERE id = %s "
        "ON CONFLICT DO NOTHING",
        (alpha,),
    )
    wait_for(
        lambda: commit_row(pg_query, alpha, sha)["tracking"] == "untracked",
        timeout=90,
        message="the sweep made the commit untracked",
    )
    got = wait_for(
        lambda: facts(ch_query, alpha, sha), timeout=60, message="untracked facts"
    )
    assert got == [("untracked", "untracked", "", "", 5)]


def test_T24_bot_commit_then_note(
    stack, bare_remote, github_webhook, pg_query, ch_query, wait_for
):
    """A commit by `copilot-swe-agent[bot]` is `bot` and 100% AI; a note uploaded later wins (ATT-007, ATT-013, ATT-017)."""
    remote = bare_remote("acme/alpha")
    bot = PlainRepo(remote, "198982749+copilot-swe-agent[bot]@users.noreply.github.com")
    sha = bot.commit({"src/main.rs": _lines(30, f"bot {uuid4().hex[:6]}")})
    bot.push()
    alpha = ensure_repo(github_webhook, pg_query, wait_for, 1001)
    land(github_webhook, remote, "0" * 40, sha)
    wait_for(
        lambda: (
            (r := commit_row(pg_query, alpha, sha))
            and r["landed"]
            and r["tracking"] == "bot"
        ),
        timeout=90,
        message="the bot commit landed as bot",
    )
    assert wait_for(
        lambda: facts(ch_query, alpha, sha), timeout=60, message="bot facts"
    ) == [("bot", "ai", "", "github-copilot-agent", 30)]
    upload_note_as_service(stack, sha, (NOTES / "ai_session.txt").read_text())
    expected = [
        ("tracked", "ai", AI_SESSION_KEY, "claude", 22),
        ("tracked", "human", "", "", 8),
    ]
    wait_for(
        lambda: facts(ch_query, alpha, sha) == expected,
        timeout=90,
        message=f"facts follow the note: {expected}",
    )
    row = commit_row(pg_query, alpha, sha)
    assert (row["tracking"], row["bot_identity"]) == ("tracked", None)


def test_T24_squash_commit_from_server_note(
    stack, bare_remote, github_webhook, pg_query, ch_query, wait_for
):
    """A platform-created (squash) commit gets its facts from the server note alone, no metrics event (REC-019)."""
    remote = bare_remote("acme/beta")
    plain = PlainRepo(remote, _email("squasher"))
    sha = plain.commit({"src/main.rs": _lines(30, f"squash {uuid4().hex[:6]}")})
    plain.push()
    beta = ensure_repo(github_webhook, pg_query, wait_for, 1002)
    land(
        github_webhook,
        remote,
        "0" * 40,
        sha,
        repository={
            "id": 1002,
            "name": "beta",
            "full_name": "acme/beta",
            "html_url": "https://github.com/acme/beta",
        },
    )
    wait_for(
        lambda: (r := commit_row(pg_query, beta, sha)) and r["landed"],
        timeout=90,
        message="the squash commit landed",
    )
    pg_query(
        "UPDATE repo_commits SET created_by_platform = true WHERE repo_id = %s AND commit_sha = %s",
        (beta, sha),
    )
    upload_note_as_service(stack, sha, (NOTES / "ai_session.txt").read_text())
    wait_for(
        lambda: (
            (r := commit_row(pg_query, beta, sha))["tracking"] == "tracked"
            and r["tracking_source"] == "server"
        ),
        timeout=90,
        message="tracked from the server note",
    )
    expected = [
        ("tracked", "ai", AI_SESSION_KEY, "claude", 22),
        ("tracked", "human", "", "", 8),
    ]
    wait_for(
        lambda: facts(ch_query, beta, sha) == expected,
        timeout=90,
        message=f"facts {expected}",
    )


def test_T24_force_push(bare_remote, github_webhook, pg_query, ch_query, wait_for):
    """A→B→C landed, then main forced to A→B': B and C are un-landed and lose their facts, B' lands (ATT-023)."""
    remote = bare_remote("acme/alpha")
    bot = PlainRepo(remote, "1+copilot-swe-agent[bot]@users.noreply.github.com")
    tag = uuid4().hex[:6]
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
    for sha in (b, c):
        wait_for(
            lambda s=sha: not commit_row(pg_query, alpha, s)["landed"],
            timeout=60,
            message=f"{sha} un-landed",
        )
        wait_for(
            lambda s=sha: facts(ch_query, alpha, s) == [],
            timeout=60,
            message=f"{sha} facts deleted",
        )
    assert commit_row(pg_query, alpha, a)["landed"]


def test_T24_no_failed_attribution_jobs(pg_query):
    """After the scenarios above no landed_scan, attribution_fact, note_arrived or sweep job has failed.

    Other tests post webhook fixtures whose `{{sha:...}}` placeholders are never rendered: their
    landed_scan jobs carry a payload that is not a SHA and are correctly rejected, so they are left out, and so are scans of repositories whose remote
    was deliberately removed (the T23 ghost repository).
    """
    failed = pg_query(
        "SELECT kind, last_error FROM jobs WHERE kind = ANY(%s) AND status = 'failed' "
        "AND NOT (kind = 'landed_scan' AND payload->>'after_sha' LIKE '{{%%') "
        "AND NOT (kind = 'landed_scan' AND last_error LIKE '%%Could not read from remote repository%%')",
        (list(FACT_JOBS),),
    )
    assert failed == [], failed

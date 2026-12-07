"""T33 e2e: merge reconciliation through the full stack with the stock pinned git-ai on both sides.

Implements REC-001 to REC-021 (the parts T33 owns), NOT-018, NFR-017, ATT-003, ATT-021, FUN-001. Alice works with git-ai
(an agent writes 40 lines of `src/app.py` in commit 1, she hand-writes 10 lines of `src/util.py` in commit 2) and opens a
PR; GitHub's merge is simulated in a "platform" clone with plain git (no git-ai), pushed to `main`, and announced with
the `push` and `pull_request` fixtures. The worker's `reconcile_merge` runs the pinned `git-ai ci local merge` in its
sandbox, whose daemon uploads the notes with the service key. Every test uses its own PR number, people and history;
the stack is shared. Remotes are handed to the worker's uid before the worker fetches them (T24 e2e).
"""

import json
import os
import subprocess
import tempfile
import time
from datetime import UTC, datetime, timedelta
from pathlib import Path
from uuid import uuid4

WORKER_UID = 10001
REPOS = {"alpha": 1001, "beta": 1002, "gamma": 1003}
JOB_TIMEOUT = 300


def _email(label):
    return f"{label}-{uuid4().hex[:8]}@acme.test"


def _lines(n, prefix):
    return "".join(f"{prefix} {i + 1}\n" for i in range(n))


def _iso(at):
    return at.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def hand_to_worker(path):
    """chown a remote to the worker's uid (the worker's git refuses a `file://` remote it does not own)."""
    os.chown(path, WORKER_UID, WORKER_UID)
    for root, dirs, files in os.walk(path):
        for name in dirs + files:
            os.chown(os.path.join(root, name), WORKER_UID, WORKER_UID)


class Plain:
    """A clone driven by plain git only: GitHub's merge machinery, or a developer without git-ai."""

    def __init__(self, remote, author="noreply@github.com"):
        self.dir = Path(tempfile.mkdtemp(prefix="t33-plain-"))
        self.author = author
        self.config = Path(tempfile.mkdtemp(prefix="t33-gitconfig-")) / "config"
        self.config.write_text("[safe]\n\tdirectory = *\n")
        self.git("clone", "--quiet", str(remote.path), str(self.dir), cwd="/")

    def git(self, *args, cwd=None):
        env = {
            "PATH": os.environ["PATH"],
            "HOME": str(self.dir),
            "GIT_CONFIG_GLOBAL": str(self.config),
            "GIT_CONFIG_NOSYSTEM": "1",
            "GIT_AUTHOR_NAME": "GitHub",
            "GIT_AUTHOR_EMAIL": self.author,
            "GIT_COMMITTER_NAME": "GitHub",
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

    def commit(self, files, message):
        for rel, content in files.items():
            path = self.dir / rel
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        self.git("add", "-A")
        self.git("commit", "--quiet", "-m", message)
        return self.git("rev-parse", "HEAD")


def repository(name):
    full = f"acme/{name}"
    return {
        "id": REPOS[name],
        "node_id": f"R_{REPOS[name]}",
        "name": name,
        "full_name": full,
        "html_url": f"https://github.com/{full}",
        "url": f"https://api.github.com/repos/{full}",
    }


def ensure_repo(github_webhook, pg_query, wait_for, name):
    def active():
        rows = pg_query(
            "SELECT id::text AS id, org_id::text AS org_id FROM repos "
            "WHERE provider = 'github' AND external_id = %s AND active",
            (str(REPOS[name]),),
        )
        return rows[0] if rows else None

    if active() is None:
        assert github_webhook("installation", "created.json").status_code in (200, 202)
    return wait_for(active, timeout=60, message=f"repo acme/{name} installed")


def sign_out(dev):
    """The CLI keeps its notes and stops uploading them (its daemon skips the flush without credentials)."""
    dev.git_ai("logout")


def sign_in(dev, stack):
    """Sign the CLI in again (install nonce, as the harness does); its daemon uploads the notes it held. A new web
    session first: the old one may have expired while the test clock moved on."""
    dev.session = stack.session(dev.email)
    nonce = dev.session.post("/v1/install-nonce")
    nonce.raise_for_status()
    dev.git_ai(
        "exchange-nonce",
        extra_env={"INSTALL_NONCE": nonce.json()["nonce"], "API_BASE": stack.base_url},
    )


class Pr:
    """One PR of one test: its repo, number, people and commits."""

    def __init__(self, name, ctx):
        self.name = name
        self.ctx = ctx
        self.number = 700_000 + int(uuid4().hex[:6], 16) % 200_000
        self.tag = uuid4().hex[:6]
        self.pr_id = None
        self.head_before = None

    # ---- setup ------------------------------------------------------------------------------------------------
    def start(self, with_gitai=True, hold_notes=False, plain_second=False):
        """`main` with a base commit; on `feature` commit 1 (40 agent lines) and commit 2 (10 human lines), pushed
        to the branch and to `refs/pull/<n>/head`. `hold_notes` signs Alice's CLI out before commit 1;
        `plain_second` has commit 2 made by a colleague without git-ai."""
        c = self.ctx
        self.remote = c["bare_remote"](f"acme/{self.name}")
        repo_row = None
        if with_gitai:
            self.alice = c["dev_user"](_email("alice"))
            self.repo = self.alice.clone(self.remote)
            self.base = self.alice.commit(
                self.repo, "base", {"README.md": f"base {self.tag}\n"}
            )
            self.alice.push(self.repo)
            hand_to_worker(self.remote.path)
            self.alice.git(
                "config", "--global", "--add", "safe.directory", "*", cwd=self.repo
            )
            repo_row = ensure_repo(
                c["github_webhook"], c["pg_query"], c["wait_for"], self.name
            )
            self.alice.git("checkout", "--quiet", "-b", "feature", cwd=self.repo)
            agent = c["fake_agent"](self.alice, self.repo)
            self.session_key = agent.session_key
            agent.write("src/app.py", _lines(40, f"ai {self.tag}"))
            if hold_notes:
                sign_out(self.alice)
            self.c1 = self.alice.commit(self.repo, "c1")
            if plain_second:
                # commit 2 by a colleague without git-ai: it never gets a note
                self.alice.git("push", "--quiet", "origin", "feature", cwd=self.repo)
                colleague = Plain(self.remote, _email("colleague"))
                colleague.git("checkout", "--quiet", "-B", "feature", "origin/feature")
                self.c2 = colleague.commit(
                    {"src/util.py": _lines(10, f"plain {self.tag}")}, "c2"
                )
                colleague.git("push", "--quiet", "origin", "feature")
                self.alice.git(
                    "pull", "--quiet", "--ff-only", "origin", "feature", cwd=self.repo
                )
            else:
                # TS20 item 3: away from the agent's tool calls, and reported as a human edit, so the lines are human
                time.sleep(3.5)
                self.alice.human_edit(
                    self.repo, "src/util.py", _lines(10, f"human {self.tag}")
                )
                self.c2 = self.alice.commit(self.repo, "c2")
            self.alice.git("push", "--quiet", "origin", "feature", cwd=self.repo)
            self.alice.git(
                "push",
                "--quiet",
                "origin",
                f"feature:refs/pull/{self.number}/head",
                cwd=self.repo,
            )
            if not hold_notes:
                self.alice.wait_note_server(self.c1)
                if not plain_second:
                    self.alice.wait_note_server(self.c2)
        else:
            dev = Plain(self.remote, _email("nogitai"))
            self.base = dev.commit({"README.md": f"base {self.tag}\n"}, "base")
            dev.git("push", "--quiet", "origin", "HEAD:refs/heads/main")
            hand_to_worker(self.remote.path)
            repo_row = ensure_repo(
                c["github_webhook"], c["pg_query"], c["wait_for"], self.name
            )
            dev.git("checkout", "--quiet", "-b", "feature")
            self.c1 = dev.commit({"src/app.py": _lines(40, f"plain {self.tag}")}, "c1")
            self.c2 = dev.commit({"src/util.py": _lines(10, f"plain {self.tag}")}, "c2")
            dev.git("push", "--quiet", "origin", "feature")
            dev.git(
                "push", "--quiet", "origin", f"feature:refs/pull/{self.number}/head"
            )
        self.repo_id = repo_row["id"]
        self.org_id = repo_row["org_id"]
        self.commits_route([self.c1, self.c2], self.base)
        self.post_pr("t33_opened.json", self.c2)
        self.pr_id = self.ctx["wait_for"](
            lambda: self.one(
                "SELECT id::text AS id FROM pull_requests WHERE repo_id = %s AND number = %s",
                (self.repo_id, self.number),
            ),
            timeout=60,
            message="the PR row exists",
        )["id"]
        return self

    def commits_route(self, shas, parent):
        """What GitHub's `GET /pulls/<n>/commits` answers (pr_upsert reads it on every refresh)."""
        listed = []
        for sha in shas:
            listed.append(
                {
                    "sha": sha,
                    "commit": {
                        "author": {
                            "email": "alice@acme.example",
                            "date": _iso(datetime.now(UTC)),
                        },
                        "committer": {
                            "email": "alice@acme.example",
                            "date": _iso(datetime.now(UTC)),
                        },
                        "message": "work",
                    },
                    "parents": [{"sha": parent}],
                }
            )
            parent = sha
        self.ctx["mock_github"].add_route(
            "GET", f"/repos/acme/{self.name}/pulls/{self.number}/commits", listed
        )

    def post_pr(self, fixture, head, at=None, **pull_request):
        at = at or datetime.now(UTC)
        repo = repository(self.name)
        patch = {
            "number": self.number,
            "repository": repo,
            "pull_request": {
                "number": self.number,
                "id": 50_000_000 + self.number,
                "node_id": f"PR_t33_{self.number}",
                "created_at": _iso(at - timedelta(hours=1)),
                "updated_at": _iso(at),
                "head": {"sha": head, "repo": repo},
                "base": {"sha": self.base, "repo": repo},
                **pull_request,
            },
        }
        if fixture == "t33_synchronize.json":
            patch["before"] = self.head_before
            patch["after"] = head
        response = self.ctx["github_webhook"](
            "pull_request", fixture, patch=patch, delivery_id=f"t33-{uuid4().hex}"
        )
        assert response.status_code == 202, response.text

    # ---- GitHub's merge ---------------------------------------------------------------------------------------
    def merge(self, method, at=None):
        """Merge in the platform clone, push `main`, post the push and the `closed` (merged) delivery."""
        platform = Plain(self.remote)
        platform.git("fetch", "--quiet", "origin", "feature")
        before = self.base
        if method == "squash":
            platform.git("merge", "--quiet", "--squash", "origin/feature")
            platform.git(
                "commit", "--quiet", "-m", f"Add the app module (#{self.number})"
            )
        elif method == "rebase":
            # main moved on by one unrelated commit before the PR was rebase-merged
            before = platform.commit({"NOTICE": f"unrelated {self.tag}\n"}, "unrelated")
            platform.git("push", "--quiet", "origin", "HEAD:refs/heads/main")
            platform.git("checkout", "--quiet", "-B", "pr", "origin/feature")
            platform.git("rebase", "--quiet", "main")
            platform.git("checkout", "--quiet", "main")
            platform.git("merge", "--quiet", "--ff-only", "pr")
        else:
            platform.git(
                "merge",
                "--quiet",
                "--no-ff",
                "-m",
                f"Merge pull request #{self.number}",
                "origin/feature",
            )
        self.merge_sha = platform.git("rev-parse", "HEAD")
        self.created = (
            []
            if method == "merge"
            else platform.git(
                "rev-list", "--reverse", self.merge_sha, f"^{before}"
            ).split()
        )
        platform.git("push", "--quiet", "origin", "HEAD:refs/heads/main")
        hand_to_worker(self.remote.path)
        response = self.ctx["github_webhook"](
            "push",
            "t33_main_push.json",
            patch={
                "before": before,
                "after": self.merge_sha,
                "repository": repository(self.name),
            },
            delivery_id=f"t33-{uuid4().hex}",
        )
        assert response.status_code == 202, response.text
        self.ctx["wait_for"](
            lambda: self.one(
                "SELECT 1 AS ok FROM pushes WHERE repo_id = %s AND after_sha = %s",
                (self.repo_id, self.merge_sha),
            ),
            timeout=60,
            message="the merge push is recorded",
        )
        at = at or datetime.now(UTC)
        self.merged_at = at.replace(microsecond=0)
        self.post_pr(
            "t33_closed_merged.json",
            self.c2,
            at=at,
            merge_commit_sha=self.merge_sha,
            merged_at=_iso(at),
            closed_at=_iso(at),
        )
        return self

    # ---- reading ----------------------------------------------------------------------------------------------
    def one(self, sql, params):
        rows = self.ctx["pg_query"](sql, params)
        return rows[0] if rows else None

    def job(self, kind="reconcile_merge", key=None):
        return self.one(
            "SELECT id::text AS id, status, attempts, last_error, waiting_on, deadline, deadline_passed "
            "FROM jobs WHERE kind = %s AND dedupe_key = %s ORDER BY created_at DESC LIMIT 1",
            (kind, key or f"rmerge:{self.pr_id}"),
        )

    def wait_job(
        self, status="done", kind="reconcile_merge", key=None, timeout=JOB_TIMEOUT
    ):
        def reached():
            row = self.job(kind, key)
            if row and row["status"] == "failed" and status != "failed":
                raise AssertionError(f"{kind} failed: {row['last_error']}")
            return row if row and row["status"] == status else None

        return self.ctx["wait_for"](
            reached, timeout=timeout, message=f"{kind} reaches {status}"
        )

    def pr_row(self):
        return self.one(
            "SELECT merge_method, state FROM pull_requests WHERE id = %s", (self.pr_id,)
        )

    def landed(self):
        return sorted(
            r["commit_sha"]
            for r in self.ctx["pg_query"](
                "SELECT commit_sha FROM pr_landed_commits WHERE pr_id = %s",
                (self.pr_id,),
            )
        )

    def commit_row(self, sha):
        return self.one(
            "SELECT tracking, tracking_source, created_by_platform, landed FROM repo_commits "
            "WHERE repo_id = %s AND commit_sha = %s",
            (self.repo_id, sha),
        )

    def latest_source(self, sha):
        row = self.one(
            "SELECT source FROM note_versions WHERE commit_sha = %s ORDER BY version DESC LIMIT 1",
            (sha,),
        )
        return row and row["source"]

    def versions(self, sha):
        return self.one(
            "SELECT count(*) AS n FROM note_versions WHERE commit_sha = %s", (sha,)
        )["n"]

    def sweep(self):
        """Run the org's sweep now (the schedule would run it within 15 minutes)."""
        self.ctx["pg_query"](
            "INSERT INTO jobs (id, org_id, kind, dedupe_key, payload, status, run_after) "
            "VALUES (gen_random_uuid(), %s, 'sweep', 'sweep', '{}'::jsonb, 'queued', now() - interval '1 day') "
            "ON CONFLICT DO NOTHING",
            (self.org_id,),
        )


def ai_lines(dev, repo, path):
    """AI-attributed line count and prompt ids of `git-ai blame --json <path>` (notes read from the server)."""
    out = json.loads(dev.git_ai("blame", "--json", path, cwd=repo).stdout)
    count = 0
    for key in out["lines"]:
        start, _, end = key.partition("-")
        count += int(end or start) - int(start) + 1
    return count, out


def blame_on_main(ctx, remote):
    bob = ctx["dev_user"](_email("bob"))
    # the remote belongs to the worker's uid now
    bob.git("config", "--global", "--add", "safe.directory", "*", cwd=bob.home)
    repo = bob.clone(remote)
    bob.git_ai("fetch-notes", cwd=repo)
    return bob, repo


def _ctx(**fixtures):
    return fixtures


def test_T33_squash_keeps_attribution(
    stack,
    dev_user,
    bare_remote,
    fake_agent,
    github_webhook,
    mock_github,
    pg_query,
    wait_for,
):
    """Squash on acme/beta: the squash commit gets a `server_reconcile` note through the CLI's upload (REC-014,
    REC-010, REC-016, REC-017, NOT-018, ATT-003, ATT-021); `git-ai blame` on main matches the PR head."""
    ctx = _ctx(
        dev_user=dev_user,
        bare_remote=bare_remote,
        fake_agent=fake_agent,
        github_webhook=github_webhook,
        mock_github=mock_github,
        pg_query=pg_query,
        wait_for=wait_for,
    )
    pr = Pr("beta", ctx).start()
    started = datetime.now(UTC) - timedelta(seconds=5)
    pr.merge("squash")
    pr.wait_job()
    squash = pr.merge_sha
    assert pr.created == [squash]
    assert pr.pr_row()["merge_method"] == "squash"
    assert pr.landed() == [squash]
    assert pr.commit_row(squash)["created_by_platform"] is True
    # the DoD query: the newest version of the squash commit's note is the platform's
    assert (
        pg_query(
            "select source from note_versions where commit_sha=%s order by version desc limit 1",
            (squash,),
        )[0]["source"]
        == "server_reconcile"
    )
    # NOT-018: it came through POST /worker/notes/upload with the service key, archived before the ack
    assert (
        pg_query(
            "SELECT count(*) AS n FROM raw_batches WHERE kind = 'notes' AND received_at >= %s "
            "AND principal_id IN (SELECT id FROM api_keys WHERE is_bootstrap)",
            (started,),
        )[0]["n"]
        >= 1
    )
    assert pr.job("pr_final", f"final:{pr.pr_id}") is not None
    wait_for(
        lambda: (
            pr.commit_row(squash)["tracking"] == "tracked"
            and pr.commit_row(squash)["tracking_source"] == "server"
        ),
        timeout=120,
        message="the squash commit is tracked from the server note",
    )

    bob, repo = blame_on_main(ctx, pr.remote)
    count, out = ai_lines(bob, repo, "src/app.py")
    assert count == 40, out
    assert any(pr.session_key in json.dumps(p) for p in out["prompts"].values()) or any(
        pid.startswith(pr.session_key) for pid in out["lines"].values()
    ), out
    assert ai_lines(bob, repo, "src/util.py")[0] == 0


def test_T33_rebase_keeps_attribution(
    stack,
    dev_user,
    bare_remote,
    fake_agent,
    github_webhook,
    mock_github,
    pg_query,
    wait_for,
):
    """Rebase merge on acme/gamma onto a main with one extra commit: both rewritten commits get server notes
    (REC-015, REC-016)."""
    ctx = _ctx(
        dev_user=dev_user,
        bare_remote=bare_remote,
        fake_agent=fake_agent,
        github_webhook=github_webhook,
        mock_github=mock_github,
        pg_query=pg_query,
        wait_for=wait_for,
    )
    pr = Pr("gamma", ctx).start()
    pr.merge("rebase")
    pr.wait_job()
    assert len(pr.created) == 2
    assert pr.pr_row()["merge_method"] == "rebase"
    assert pr.landed() == sorted(pr.created)
    for sha in pr.created:
        assert pr.latest_source(sha) == "server_reconcile", sha
        assert pr.commit_row(sha)["created_by_platform"] is True
    bob, repo = blame_on_main(ctx, pr.remote)
    assert ai_lines(bob, repo, "src/app.py")[0] == 40
    assert ai_lines(bob, repo, "src/util.py")[0] == 0


def test_T33_merge_commit_noop(
    stack,
    dev_user,
    bare_remote,
    fake_agent,
    github_webhook,
    mock_github,
    pg_query,
    wait_for,
):
    """`git merge --no-ff` on acme/alpha: no CLI run, `merge`, the PR's own commits landed, no note on the merge
    commit, and blame on main still shows the agent's lines (REC-012, REC-016, ATT-003)."""
    ctx = _ctx(
        dev_user=dev_user,
        bare_remote=bare_remote,
        fake_agent=fake_agent,
        github_webhook=github_webhook,
        mock_github=mock_github,
        pg_query=pg_query,
        wait_for=wait_for,
    )
    pr = Pr("alpha", ctx).start()
    pr.merge("merge")
    pr.wait_job()
    assert pr.pr_row()["merge_method"] == "merge"
    assert pr.landed() == sorted([pr.c1, pr.c2])
    # no CLI ran: nothing was written for the merge commit and no platform version exists for the PR's commits
    assert pr.latest_source(pr.merge_sha) is None
    for sha in (pr.c1, pr.c2):
        assert pr.latest_source(sha) == "client"
    assert (
        pr.commit_row(pr.merge_sha) is None
        or pr.commit_row(pr.merge_sha)["created_by_platform"] is False
    )
    bob, repo = blame_on_main(ctx, pr.remote)
    assert ai_lines(bob, repo, "src/app.py")[0] == 40


def test_T33_late_note_wakes_job(
    stack,
    dev_user,
    bare_remote,
    fake_agent,
    github_webhook,
    mock_github,
    pg_query,
    wait_for,
):
    """Alice's notes are held (signed out) when the PR is squash-merged: the job parks on commit 1's note with the
    deadline 24 h after the merge; her notes arrive, the job wakes and completes (REC-003, REC-004)."""
    ctx = _ctx(
        dev_user=dev_user,
        bare_remote=bare_remote,
        fake_agent=fake_agent,
        github_webhook=github_webhook,
        mock_github=mock_github,
        pg_query=pg_query,
        wait_for=wait_for,
    )
    pr = Pr("beta", ctx).start(hold_notes=True)
    pr.merge("squash")
    parked = pr.wait_job("parked")
    assert parked["waiting_on"] == f"note:{pr.c1}"
    assert parked["deadline"] == pr.merged_at + timedelta(hours=24)
    sign_in(pr.alice, stack)
    pr.alice.wait_note_server(pr.c1)
    pr.wait_job()
    wait_for(
        lambda: pr.latest_source(pr.merge_sha) == "server_reconcile",
        timeout=60,
        message="the squash commit has the platform's note",
    )


def test_T33_deadline_passed(
    stack,
    dev_user,
    bare_remote,
    fake_agent,
    github_webhook,
    mock_github,
    pg_query,
    wait_for,
    clock,
):
    """The notes never arrive: 25 h later the sweep re-queues the parked job with `deadline_passed`, which treats the
    pending commits as untracked and completes without parking again (REC-005)."""
    ctx = _ctx(
        dev_user=dev_user,
        bare_remote=bare_remote,
        fake_agent=fake_agent,
        github_webhook=github_webhook,
        mock_github=mock_github,
        pg_query=pg_query,
        wait_for=wait_for,
    )
    pr = Pr("beta", ctx).start(hold_notes=True)
    pr.merge("squash")
    pr.wait_job("parked")
    clock.advance(timedelta(hours=25))
    pr.sweep()
    done = pr.wait_job()
    assert done["deadline_passed"] is True
    assert pr.job()["waiting_on"] is None


def test_T33_all_untracked(
    stack,
    dev_user,
    bare_remote,
    fake_agent,
    github_webhook,
    mock_github,
    pg_query,
    ch_query,
    wait_for,
    clock,
):
    """A developer without git-ai: once the grace period ends the job completes without the CLI and the squash
    commit is `untracked`, never human (REC-006, D10)."""
    ctx = _ctx(
        dev_user=dev_user,
        bare_remote=bare_remote,
        fake_agent=fake_agent,
        github_webhook=github_webhook,
        mock_github=mock_github,
        pg_query=pg_query,
        wait_for=wait_for,
    )
    pr = Pr("beta", ctx).start(with_gitai=False)
    pr.merge("squash")
    pr.wait_job("parked")  # the commits are pending until the grace period ends
    clock.advance(timedelta(hours=25))
    pr.sweep()
    pr.wait_job()
    assert pr.latest_source(pr.merge_sha) is None  # the CLI did not run
    wait_for(
        lambda: pr.commit_row(pr.merge_sha)["tracking"] == "untracked",
        timeout=120,
        message="the squash commit is untracked",
    )
    human = ch_query(
        "SELECT count() AS n FROM fact_landed_attribution FINAL "
        "WHERE repo_id = {repo:UUID} AND commit_sha = {sha:String} AND origin_kind = 'human'",
        {"repo": pr.repo_id, "sha": pr.merge_sha},
    )
    assert int(human[0]["n"]) == 0


def test_T33_late_note_after_deadline_reruns(
    stack,
    dev_user,
    bare_remote,
    fake_agent,
    github_webhook,
    mock_github,
    pg_query,
    wait_for,
    clock,
):
    """REC-021: the merge completed with the commits untracked; 10 days later Alice's notes arrive, `note_arrived`
    re-queues `reconcile_merge`, the squash commit gets a `server_reconcile` note and becomes tracked."""
    ctx = _ctx(
        dev_user=dev_user,
        bare_remote=bare_remote,
        fake_agent=fake_agent,
        github_webhook=github_webhook,
        mock_github=mock_github,
        pg_query=pg_query,
        wait_for=wait_for,
    )
    pr = Pr("beta", ctx).start(hold_notes=True)
    pr.merge("squash")
    first = pr.wait_job("parked")
    clock.advance(timedelta(hours=25))
    pr.sweep()
    pr.wait_job()
    wait_for(
        lambda: pr.commit_row(pr.merge_sha)["tracking"] == "untracked",
        timeout=120,
        message="the squash commit is untracked",
    )
    clock.advance(timedelta(days=10))
    sign_in(pr.alice, stack)
    pr.alice.wait_note_server(pr.c1, timeout=60)
    rerun = wait_for(
        lambda: (
            (row := pr.job())
            and row["id"] != first["id"]
            and row["status"] == "done"
            and row
        ),
        timeout=JOB_TIMEOUT,
        message="note_arrived re-ran reconcile_merge",
    )
    assert rerun["deadline_passed"] is False
    wait_for(
        lambda: (
            pr.latest_source(pr.merge_sha) == "server_reconcile"
            and pr.commit_row(pr.merge_sha)["tracking"] == "tracked"
        ),
        timeout=120,
        message="the squash commit is tracked from the platform's note",
    )
    bob, repo = blame_on_main(ctx, pr.remote)
    assert ai_lines(bob, repo, "src/app.py")[0] == 40


def test_T33_idempotent(
    stack,
    dev_user,
    bare_remote,
    fake_agent,
    github_webhook,
    mock_github,
    pg_query,
    wait_for,
):
    """Re-running `reconcile_merge` for a reconciled squash changes no row and adds no note version (REC-020)."""
    ctx = _ctx(
        dev_user=dev_user,
        bare_remote=bare_remote,
        fake_agent=fake_agent,
        github_webhook=github_webhook,
        mock_github=mock_github,
        pg_query=pg_query,
        wait_for=wait_for,
    )
    pr = Pr("beta", ctx).start()
    pr.merge("squash")
    first = pr.wait_job()
    before = (pr.pr_row()["merge_method"], pr.landed(), pr.versions(pr.merge_sha))
    assert before[2] >= 1
    pg_query(
        "INSERT INTO jobs (id, org_id, kind, dedupe_key, payload, status, run_after) "
        "VALUES (gen_random_uuid(), %s, 'reconcile_merge', %s, %s::jsonb, 'queued', now() - interval '1 day')",
        (pr.org_id, f"rmerge:{pr.pr_id}", json.dumps({"pr_id": pr.pr_id})),
    )
    wait_for(
        lambda: (
            (row := pr.job()) and row["id"] != first["id"] and row["status"] == "done"
        ),
        timeout=JOB_TIMEOUT,
        message="the second run finished",
    )
    assert (
        pr.pr_row()["merge_method"],
        pr.landed(),
        pr.versions(pr.merge_sha),
    ) == before


def test_T33_sync_ordinary_push(
    stack,
    dev_user,
    bare_remote,
    fake_agent,
    github_webhook,
    mock_github,
    pg_query,
    wait_for,
):
    """A push that extends the PR head queues the snapshot at once, with no sandbox and no wait for notes, although
    the new commit's note never arrives (REC-018 AC2, FUN-001)."""
    ctx = _ctx(
        dev_user=dev_user,
        bare_remote=bare_remote,
        fake_agent=fake_agent,
        github_webhook=github_webhook,
        mock_github=mock_github,
        pg_query=pg_query,
        wait_for=wait_for,
    )
    pr = Pr("beta", ctx).start()
    helper = Plain(pr.remote, _email("helper"))
    helper.git("checkout", "--quiet", "-B", "feature", "origin/feature")
    c3 = helper.commit({"src/more.py": f"more {pr.tag}\n"}, "c3 without git-ai")
    helper.git(
        "push", "--quiet", "origin", "feature", f"feature:refs/pull/{pr.number}/head"
    )
    hand_to_worker(pr.remote.path)
    pr.commits_route([pr.c1, pr.c2, c3], pr.base)
    pr.head_before = pr.c2
    pr.post_pr("t33_synchronize.json", c3)
    pr.wait_job(kind="reconcile_sync", key=f"rsync:{pr.pr_id}:{c3}")
    assert pr.job("pr_snapshot", f"snap:{pr.pr_id}:{c3}") is not None
    assert pr.latest_source(c3) is None


def test_T33_sync_after_rebase(
    stack,
    dev_user,
    bare_remote,
    fake_agent,
    github_webhook,
    mock_github,
    pg_query,
    wait_for,
):
    """The PR is rebased onto a newer main (GitHub's "update branch" with plain git) and force-pushed: `reconcile_sync`
    runs `git-ai ci local sync` and the rewritten head commits get server notes (REC-018 AC1, FUN-001)."""
    ctx = _ctx(
        dev_user=dev_user,
        bare_remote=bare_remote,
        fake_agent=fake_agent,
        github_webhook=github_webhook,
        mock_github=mock_github,
        pg_query=pg_query,
        wait_for=wait_for,
    )
    pr = Pr("beta", ctx).start()
    # Alice first pushes a third commit (an ordinary push): its reconcile_sync fetches the PR head into the mirror
    c3 = pr.alice.commit(pr.repo, "c3", {"src/more.py": f"more {pr.tag}\n"})
    pr.alice.git(
        "push",
        "--quiet",
        "origin",
        "feature",
        f"feature:refs/pull/{pr.number}/head",
        cwd=pr.repo,
    )
    pr.alice.wait_note_server(c3)
    hand_to_worker(pr.remote.path)
    pr.commits_route([pr.c1, pr.c2, c3], pr.base)
    pr.head_before = pr.c2
    pr.post_pr("t33_synchronize.json", c3)
    pr.wait_job(kind="reconcile_sync", key=f"rsync:{pr.pr_id}:{c3}")
    # then the branch is rebased onto a newer main by plain git and force-pushed
    platform = Plain(pr.remote)
    platform.commit({"NOTICE": f"main moves {pr.tag}\n"}, "main moves")
    platform.git("push", "--quiet", "origin", "HEAD:refs/heads/main")
    platform.git("checkout", "--quiet", "-B", "feature", "origin/feature")
    platform.git("rebase", "--quiet", "main")
    head = platform.git("rev-parse", "HEAD")
    rewritten = platform.git("rev-list", "--reverse", head, "^main").split()
    assert len(rewritten) == 3
    platform.git(
        "push",
        "--quiet",
        "--force",
        "origin",
        "feature",
        f"feature:refs/pull/{pr.number}/head",
    )
    hand_to_worker(pr.remote.path)
    pr.commits_route(rewritten, platform.git("rev-parse", "main"))
    pr.head_before = c3
    pr.post_pr("t33_synchronize.json", head)
    pr.wait_job(kind="reconcile_sync", key=f"rsync:{pr.pr_id}:{head}")
    for sha in rewritten:
        assert pr.latest_source(sha) == "server_reconcile", sha
    assert pr.job("pr_snapshot", f"snap:{pr.pr_id}:{head}") is not None


def test_T33_rebase_partial_tracking(
    stack,
    dev_user,
    bare_remote,
    fake_agent,
    github_webhook,
    mock_github,
    pg_query,
    wait_for,
    clock,
):
    """Rebase merge on acme/gamma where commit 1 has Alice's note and commit 2 was made without git-ai: past the grace
    period commit 2 is untracked, the real CLI runs, and the job waits only for commit 1's rewritten note (no false
    "notes not uploaded"; REC-006, REC-009); commit 1's copy gets the platform's note, commit 2's copy none."""
    ctx = _ctx(
        dev_user=dev_user,
        bare_remote=bare_remote,
        fake_agent=fake_agent,
        github_webhook=github_webhook,
        mock_github=mock_github,
        pg_query=pg_query,
        wait_for=wait_for,
    )
    pr = Pr("gamma", ctx).start(plain_second=True)
    pr.merge("rebase")
    pr.wait_job("parked")  # commit 2 is pending until the grace period ends
    clock.advance(timedelta(hours=25))
    pr.sweep()
    done = pr.wait_job()
    assert done["deadline_passed"] is True
    assert done["attempts"] == 0, done["last_error"]
    first, second = pr.created
    # observed with the pinned CLI: it prints "no AI authorship to track" (it judges a rebase by its tip, whose source
    # is untracked) but has rewritten commit 1's note, which the job's `git-ai await` lets the daemon upload
    assert pr.latest_source(first) == "server_reconcile"
    assert pr.latest_source(second) is None

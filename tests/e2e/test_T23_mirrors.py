"""T23 e2e: repo_sync builds a bare mirror per installed repo (GH-010, GH-012, GH-013, GH-014).

The worker's mirrors live on the `mirrors` volume (mounted read-only into the runner at MIRROR_ROOT). The remotes are
bare repos under /remotes (`GITHUB_GIT_URL_TEMPLATE=file:///remotes/{full_name}.git`); mock-github answers
`GET /repositories/{id}` and `GET /repos/{full_name}/forks` from `tests/mock-github/routes/t23_*.json`.
"""

import os
import subprocess
import tempfile
from datetime import timedelta
from pathlib import Path

WORKER_UID = 10001  # the `gitai` user of the worker image
MIRROR_ROOT = Path(os.environ.get("MIRROR_ROOT", "/var/lib/gitai/mirrors"))
GIT_ENV = {
    **os.environ,
    "GIT_AUTHOR_NAME": "T23 Test",
    "GIT_AUTHOR_EMAIL": "t23@example.test",
    "GIT_COMMITTER_NAME": "T23 Test",
    "GIT_COMMITTER_EMAIL": "t23@example.test",
    "GIT_CONFIG_GLOBAL": "/dev/null",
}


def git(*args, cwd=None, bare=None):
    """Run git with an argument list; `bare` is a mirror or remote directory owned by another user (worker uid)."""
    prefix = ["-c", "safe.directory=*"]
    if bare is not None:
        prefix += ["--git-dir", str(bare)]
    result = subprocess.run(
        ["git", *prefix, *args],
        cwd=cwd,
        env=GIT_ENV,
        check=True,
        capture_output=True,
        text=True,
    )
    return result.stdout.strip()


def push_commits(remote, count):
    """Push `count` commits to main of the bare `remote`; returns the shas, oldest first."""
    with tempfile.TemporaryDirectory(prefix="t23-work-") as work:
        git("init", "--quiet", "--initial-branch=main", cwd=work)
        shas = []
        for n in range(count):
            git("commit", "--quiet", "--allow-empty", "-m", f"t23 commit {n}", cwd=work)
            shas.append(git("rev-parse", "HEAD", cwd=work))
        git("push", "--quiet", "--force", str(remote.path), "main", cwd=work)
    return shas


def hand_to_worker(path):
    """chown a remote to the worker's uid. The worker image trusts every directory in /etc/gitconfig, but the gitops
    runner sets GIT_CONFIG_NOSYSTEM=1, so git refuses a root-owned `file://` remote as "dubious ownership"."""
    os.chown(path, WORKER_UID, WORKER_UID)
    for root, dirs, files in os.walk(path):
        for name in dirs + files:
            os.chown(os.path.join(root, name), WORKER_UID, WORKER_UID)


def test_T23_install_creates_mirrors(
    bare_remote, github_webhook, pg_query, wait_for, clock
):
    """GH-010, GH-012: an installation event gives three mirrors, each with refs/heads/main and the PR heads."""
    heads = {}
    pr_heads = {}
    for name, prs in (("alpha", 2), ("beta", 0), ("gamma", 0)):
        remote = bare_remote(f"acme/{name}")
        shas = push_commits(remote, 3)
        heads[name] = shas[-1]
        for number in range(1, prs + 1):
            sha = shas[number - 1]
            git("update-ref", f"refs/pull/{number}/head", sha, bare=remote.path)
            pr_heads[number] = sha
        hand_to_worker(remote.path)

    assert github_webhook("installation", "created.json").status_code in (200, 202)
    # a repo_sync of an earlier test run may sit in a retry backoff: make it due
    clock.advance(timedelta(hours=1))

    repos = {}

    def mirrors_ready():
        rows = pg_query(
            "SELECT id, full_name, mirror_path, last_fetched_at, default_branch FROM repos "
            "WHERE provider = 'github' AND external_id IN ('1001', '1002', '1003')"
        )
        repos.update({row["full_name"]: row for row in rows})
        if len(rows) != 3:
            return False
        for name, sha in heads.items():
            row = repos.get(f"acme/{name}")
            mirror = MIRROR_ROOT / f"{row['id']}.git"
            if not mirror.is_dir():
                return False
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
                env=GIT_ENV,
                capture_output=True,
                text=True,
                check=False,
            )
            if tip.stdout.strip() != sha:
                return False
        return True

    wait_for(mirrors_ready, timeout=60, message="three mirrors with refs/heads/main")

    for name, sha in heads.items():
        row = repos[f"acme/{name}"]
        mirror = MIRROR_ROOT / f"{row['id']}.git"
        assert row["mirror_path"] == str(mirror)
        assert row["last_fetched_at"] is not None
        assert git("config", "gc.auto", bare=mirror) == "0"
        # no token in any mirror's config (the e2e remotes are file:// URLs, so this checks the config is clean)
        assert "x-access-token" not in (mirror / "config").read_text()

    alpha = MIRROR_ROOT / f"{repos['acme/alpha']['id']}.git"
    refs = git(
        "for-each-ref", "--format=%(refname) %(objectname)", "refs/pull", bare=alpha
    )
    assert sorted(refs.splitlines()) == sorted(
        f"refs/pull/{number}/head {sha}" for number, sha in pr_heads.items()
    )

    # GH-012: the first sync of each repo queued the first landed scan and the backfill
    for name in heads:
        repo_id = repos[f"acme/{name}"]["id"]
        kinds = {
            row["kind"]
            for row in pg_query(
                "SELECT kind FROM jobs WHERE payload->>'repo_id' = %s", (str(repo_id),)
            )
        }
        assert {"landed_scan", "github_backfill"} <= kinds

    # GH-013, GH-014: alpha's fork resolves to alpha through an alias
    aliases = pg_query(
        "SELECT source FROM repo_aliases WHERE repo_id = %s AND url_key = %s",
        (repos["acme/alpha"]["id"], "https://github.com/alice/alpha"),
    )
    assert [row["source"] for row in aliases] == ["fork"]

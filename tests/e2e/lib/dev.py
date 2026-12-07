"""A simulated developer: an isolated HOME, git config and git-ai install, driven only through the CLI."""

import json
import os
import re
import shutil
import signal
import subprocess
from pathlib import Path

import pytest

from .db import pg_query
from .wait import wait_for

CA_CERTS = "/etc/ssl/certs/ca-certificates.crt"
ARTIFACTS = Path(__file__).resolve().parent.parent / "artifacts"


def slug(email):
    return re.sub(r"[^a-z0-9]+", "-", email.lower()).strip("-")


class DevUser:
    def __init__(self, email, home, env, session=None):
        self.email = email
        self.home = home
        self.env = env
        self.session = session

    def run(self, cmd, cwd, check=True, input=None, extra_env=None):
        """Run `cmd` with `self.env` (plus `extra_env`) only, never the runner's environment."""
        result = subprocess.run(
            cmd,
            check=False,
            cwd=cwd,
            env={**self.env, **(extra_env or {})},
            capture_output=True,
            text=True,
            input=input,
        )
        if check and result.returncode != 0:
            raise AssertionError(
                f"{' '.join(cmd[:4])} exited {result.returncode} in {cwd}\nstdout: {result.stdout}\nstderr: {result.stderr}"
            )
        return result

    def git(self, *args, cwd, check=True):
        return self.run(["git", *args], cwd=cwd, check=check)

    def git_ai(self, *args, cwd=None, check=True, extra_env=None):
        """Run `git-ai` found on `env["PATH"]`: the E2E_CLIENT_GITAI_BIN override when it is set."""
        return self.run(
            ["git-ai", *args], cwd=cwd or self.home, check=check, extra_env=extra_env
        )

    def clone(self, remote, name=None):
        """Clone `remote` by its GitHub URL; origin stays `https://github.com/...` (the redirect is `insteadOf`)."""
        destination = self.home / "src" / (name or remote.full_name.split("/")[1])
        destination.parent.mkdir(parents=True, exist_ok=True)
        self.git("clone", "--quiet", remote.github_url, str(destination), cwd=self.home)
        return destination

    def commit(self, repo, message, files=None):
        """Write `files`, commit everything and return the SHA; then let the daemon finish writing the note."""
        for rel_path, content in (files or {}).items():
            path = Path(repo) / rel_path
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_text(content)
        self.git("add", "-A", cwd=repo)
        self.git("commit", "--quiet", "-m", message, cwd=repo)
        sha = self.git("rev-parse", "HEAD", cwd=repo).stdout.strip()
        self.git_ai("await", "--timeout", "30", cwd=repo, check=False)
        return sha

    def push(self, repo, ref="main"):
        self.git("push", "--quiet", "origin", ref, cwd=repo)

    def wait_note_local(self, repo, sha, timeout=30):
        """For the `git_notes` backend: the note text once `refs/notes/ai` has it."""

        def note():
            result = self.git("notes", "--ref=ai", "show", sha, cwd=repo, check=False)
            return result.stdout if result.returncode == 0 else None

        return wait_for(note, timeout=timeout, message=f"no local note for {sha}")

    def wait_note_server(self, sha, timeout=30):
        """For the `http` backend: the note content once the server has stored it."""

        def note():
            rows = pg_query("SELECT content FROM notes WHERE commit_sha = %s", (sha,))
            return rows[0]["content"] if rows else None

        return wait_for(note, timeout=timeout, message=f"no server note for {sha}")

    def human_edit(self, repo, rel_path, content):
        """Write `content` to `rel_path` as a human and tell the CLI, like an editor extension does:
        `git-ai checkpoint known_human --editor e2e-harness -- <path>` (upstream `git_ai_handlers.rs`, the `known_human`
        preset). Without it, human lines in a commit that also holds agent work are attributed to the AI session.
        Works for files the agent did not write; lines added to an agent-written file stay AI (T09-q3)."""
        path = Path(repo) / rel_path
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(content)
        self.git_ai(
            "checkpoint",
            "known_human",
            "--editor",
            "e2e-harness",
            "--",
            rel_path,
            cwd=repo,
        )

    def whoami(self):
        return self.git_ai("whoami").stdout

    def stop(self, failed=False, test_name="test"):
        """Stop the daemon, kill anything left that runs with this HOME, optionally keep the CLI log files, delete HOME."""
        self.git_ai("bg", "shutdown", check=False)
        kill_processes_with_home(self.home)
        if failed:
            target = ARTIFACTS / test_name / slug(self.email)
            ARTIFACTS.mkdir(parents=True, exist_ok=True)
            (ARTIFACTS / ".gitignore").write_text("*\n")
            # Only the *.log files: the rest of ~/.git-ai (credentials of a logged-in user, databases) is never copied.
            target.mkdir(parents=True, exist_ok=True)
            for log in (self.home / ".git-ai").rglob("*.log"):
                if log.is_file() and not log.is_symlink():
                    shutil.copy(log, target / log.name)
        shutil.rmtree(self.home, ignore_errors=True)


def kill_processes_with_home(home):
    """SIGKILL every process whose environment has HOME=<home> (reads /proc/<pid>/environ; Linux only)."""
    marker = f"HOME={home}".encode()
    for entry in Path("/proc").glob("[0-9]*"):
        if int(entry.name) == os.getpid():
            continue
        try:
            if marker in (entry / "environ").read_bytes().split(b"\0"):
                os.kill(int(entry.name), signal.SIGKILL)
        except (OSError, ProcessLookupError):
            continue


def make_dev_user(
    base_url, stack, tmp_path, email, role, teams, login, notes_backend, **login_options
):
    """Create the developer: HOME, git config, `~/.git-ai/config.json`, hooks, daemon and (optionally) a login.

    `stack` is only used when `login` is true.
    """
    home = tmp_path / "homes" / slug(email)
    home.mkdir(parents=True)
    env = {
        "HOME": str(home),
        "PATH": os.environ["PATH"],
        "SSL_CERT_FILE": CA_CERTS,
        "LANG": "C.UTF-8",
        "GIT_TERMINAL_PROMPT": "0",
    }
    override = os.environ.get("E2E_CLIENT_GITAI_BIN", "")
    if override:
        binary = Path(override)
        if not (binary.is_file() and os.access(binary, os.X_OK)):
            pytest.fail(
                f"E2E_CLIENT_GITAI_BIN={override} is not an executable file inside the runner",
                pytrace=False,
            )
        (home / "bin").mkdir()
        (home / "bin" / "git-ai").symlink_to(binary)
        env["PATH"] = f"{home / 'bin'}:{env['PATH']}"

    dev = DevUser(email, home, env)
    try:
        for key, value in (
            ("user.name", email.split("@")[0]),
            ("user.email", email),
            ("init.defaultBranch", "main"),
            ("url.file:///remotes/.insteadOf", "https://github.com/"),
        ):
            dev.git("config", "--global", key, value, cwd=home)
        config_dir = home / ".git-ai"
        config_dir.mkdir()
        (config_dir / "config.json").write_text(
            json.dumps(
                {
                    "api_base_url": base_url,
                    "notes_backend": {"kind": notes_backend},
                    "disable_version_checks": True,
                    "disable_auto_updates": True,
                }
            )
        )
        dev.git_ai("install-hooks")
        if dev.git_ai("bg", "status", check=False).returncode != 0:
            dev.git_ai("bg", "start")
        if login:
            dev.session = stack.session(email, role, teams, **login_options)
            nonce = dev.session.post("/v1/install-nonce")
            nonce.raise_for_status()
            dev.git_ai(
                "exchange-nonce",
                extra_env={
                    "INSTALL_NONCE": nonce.json()["nonce"],
                    "API_BASE": base_url,
                },
            )
            if email not in dev.whoami():
                raise AssertionError(f"git-ai whoami does not show {email}")
    except BaseException:
        dev.stop()
        raise
    return dev

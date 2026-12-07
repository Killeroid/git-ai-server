#!/usr/bin/env python3
"""The steps of deploy/rollout/custom-agents.md, run by T09's fake agent (OPS-023). Called by test_linux_install.sh.

    custom_agent_demo.py <path to tests/e2e/lib/agent.py> <git-ai binary>

Makes a repository with a base commit, lets the fake agent write one file through checkpoints (before and after the write,
as an in-house agent's write hook would), commits, waits for the background service and prints one JSON line with the
commit SHA and the session key. The caller then checks the server has the note.
"""

import importlib.util
import json
import subprocess
import sys
import tempfile
from pathlib import Path


class Developer:
    """What FakeAgent needs from a developer: a home directory and a way to run git-ai."""

    def __init__(self, binary: Path):
        self.binary = binary
        self.home = Path.home()

    def git_ai(self, *args, cwd=None, check=True):
        return subprocess.run([str(self.binary), *args], cwd=cwd, check=check, capture_output=True, text=True)


def git(repo: Path, *args: str) -> str:
    identity = ["-c", "user.name=custom-agent", "-c", "user.email=agent@invalid", "-c", "commit.gpgsign=false"]
    done = subprocess.run(["git", *identity, *args], cwd=repo, check=True, capture_output=True, text=True)
    return done.stdout.strip()


def main() -> None:
    agent_module, binary = Path(sys.argv[1]), Path(sys.argv[2])
    spec = importlib.util.spec_from_file_location("fake_agent", agent_module)
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)

    repo = Path(tempfile.mkdtemp(prefix="custom-agent-"))
    git(repo, "init", "-q", ".")
    git(repo, "remote", "add", "origin", f"https://github.com/gitai-demo/custom-agent-{repo.name}.git")
    (repo / "README.md").write_text("base\n")
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "base")
    dev = Developer(binary)
    agent = module.FakeAgent(dev, repo)
    agent.write("src/ai.py", "".join(f"print({i})\n" for i in range(6)))
    git(repo, "add", "-A")
    git(repo, "commit", "-q", "-m", "agent work")
    sha = git(repo, "rev-parse", "HEAD")
    dev.git_ai("await", "--timeout", "30", cwd=repo, check=False)
    blame = dev.git_ai("blame", "src/ai.py", cwd=repo).stdout
    print(json.dumps({"sha": sha, "session_key": agent.session_key, "blame_names_agent": "claude" in blame.lower()}))


if __name__ == "__main__":
    main()

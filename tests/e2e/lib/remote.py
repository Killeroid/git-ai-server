"""Bare repositories under the shared /remotes volume that look like GitHub repos to the CLI."""

import shutil
import subprocess
from pathlib import Path

REMOTES = Path("/remotes")


class Remote:
    """`/remotes/<full_name>.git`; clones use `github_url`, which `url.file:///remotes/.insteadOf` redirects here."""

    def __init__(self, full_name):
        self.full_name = full_name
        self.path = REMOTES / f"{full_name}.git"
        self.github_url = f"https://github.com/{full_name}.git"

    def create(self):
        shutil.rmtree(self.path, ignore_errors=True)
        self.path.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run(
            [
                "git",
                "init",
                "--bare",
                "--quiet",
                "--initial-branch=main",
                str(self.path),
            ],
            check=True,
        )

    def remove(self):
        shutil.rmtree(self.path, ignore_errors=True)

    def log(self, ref="main"):
        """SHAs reachable from `ref`, newest first (empty when the ref does not exist yet)."""
        result = subprocess.run(
            ["git", "--git-dir", str(self.path), "log", "--format=%H", ref],
            check=False,
            capture_output=True,
            text=True,
        )
        return result.stdout.split() if result.returncode == 0 else []

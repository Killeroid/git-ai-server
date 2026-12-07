# Dev containers (T45)

The feature `gitai-teams` (`feature/`) installs the pinned git-ai for the container's remote user at image build time, writes `~/.git-ai/config.json`
(`gitai_env = devcontainer`, `notes_backend.kind = http`), writes `/etc/claude-code/managed-settings.json` with content logging off and, for the
`helper` variant, installs `/usr/local/bin/gitai-otel-helper`.

1. Copy `feature/` into your repository as `.devcontainer/gitai-teams/` (a local feature must live next to `devcontainer.json`).
2. Configure it:

```json
{
  "remoteUser": "vscode",
  "features": {
    "./gitai-teams": {
      "baseUrl": "https://gitai.example.com",
      "settingsVariant": "helper",
      "helperUrl": "https://gitai.example.com/downloads/gitai-otel-helper/<version>/gitai-otel-helper-<target>",
      "helperSha256": "<hex from SHA256SUMS>"
    }
  },
  "postStartCommand": "git-ai bg start --retry-secs 10 || true",
  "postAttachCommand": "git-ai whoami >/dev/null 2>&1 || echo 'Run: git-ai login && gitai-otel-helper login'"
}
```

Options: `baseUrl` (required, https), `settingsVariant` (`helper` default, or `pilot` with `sharedToken`), `helperUrl`, `helperSha256`. Requirements: a Debian or
Ubuntu base (curl and python3 are installed when missing), a non-root `remoteUser`, and a server reachable from the image build. The build fails
(exit 2 bad option, 3 download or checksum, 4 install step) rather than producing a half-configured image. The feature pins the git-ai release of this kit
and fails if the server offers another.

**Sign-in is per container.** `~/.git-ai` is deliberately not mounted from the host: sharing it would share the daemon's lock and local database between host
and container. Run `git-ai login` and `gitai-otel-helper login` once in each container; a rebuilt container needs a new sign-in. The `postAttachCommand` above
reminds the developer.

**The `pilot` variant puts the shared token in an image layer** and in `devcontainer.json`: anyone who can pull the image can read it. Use it only for
private pilot images; prefer `helper`.

Check inside the container with `verify.sh` (`../verify.sh`).
Test: `tests/test_devcontainer.sh` builds a sample image (with the `devcontainer` CLI pinned to 0.90.0 when installed; otherwise it runs the feature's `install.sh` in a
`docker build`, which is not the same code path).

# Developer rollout kit (T45)

One script per platform puts a developer machine into a known-good state: the pinned git-ai installed and pointed at
our server, its background service registered at login, Claude Code managed settings with content logging off, and the
OTel helper installed. The developer then signs in twice (`git-ai login`, `gitai-otel-helper login`).
Developer steps: [USER-GUIDE.md](USER-GUIDE.md). In-house agents: [custom-agents.md](custom-agents.md).

## What IT needs

| Item | Where it comes from |
|---|---|
| Base URL | The server's public HTTPS origin, for example `https://gitai.example.com` (no trailing slash). Plain `http://` is refused. |
| Settings variant | `helper` (default): per-user OTel tokens through `gitai-otel-helper`. `pilot`: one shared OTLP token (D51), minted with `node server/packages/api/dist/bin/mint-otel-token.js --shared --days N`. The shared token is a secret: keep it in the MDM's secret store, never in git. |
| Helper URL and checksum (`helper` only) | `{base-url}/downloads/gitai-otel-helper/<version>/gitai-otel-helper-<target>[.exe]` and its line in the `SHA256SUMS` next to it (OTL-019, T19). |
| python3 and curl | Needed on macOS and Linux (JSON merge, download). macOS: from the Xcode command line tools. |

The kit is built for one release. Every installer pins the tag in `deploy/client-config/releases/PINNED_VERSION`
(`v1.7.7` today) and its checksums, and **exits 3 when the server offers another tag**. When the pin moves (README of
`deploy/client-config`, "Bump the pinned version"), take the kit from the same commit: it carries the new script hashes.
Nothing else changes on clients: git-ai's own update check follows the server's version.

## Parameters (the same everywhere; flags for `.sh`, named parameters for `.ps1`)

| Flag | Parameter | Meaning |
|---|---|---|
| `--base-url URL` | `-BaseUrl` | Required, `https://` only. |
| `--settings pilot or helper` | `-Settings` | Default `helper`. |
| `--shared-token-stdin`, environment `GITAI_SHARED_TOKEN`, `--shared-token TOKEN` | the environment variable `GITAI_SHARED_TOKEN`, `-SharedToken` | Required with `pilot`. Prefer stdin or the environment: a token on the command line is visible in the process list and the script warns when it is used. Letters, digits and `._~+/=-`, at most 2048 characters. The api refuses the shared token (401 `shared_token_single_org`, 09 G36 item 15) once the deployment serves more than one org: use `helper` there. |
| `--env-tag laptop, wsl, devcontainer or remote` | `-EnvTag` | Written to `custom_attributes.gitai_env` in `~/.git-ai/config.json`; defaults: `laptop` (macOS, Windows, Linux), `wsl` (WSL script), `devcontainer` (feature). |
| `--helper-url URL`, `--helper-sha256 HEX` | `-HelperUrl`, `-HelperSha256` | Required with `helper`. A wrong checksum exits 3 and installs nothing. |
| `--user NAME` | (the logged-on user) | Linux: required when run as root. macOS: default is the console user. |
| `--dry-run` | `-DryRun` | Logs what would happen, writes nothing. |

Exit codes: 0 success, 2 bad arguments, 3 download or checksum failure (also: wrong pinned tag), 4 a step failed (also: nobody is
logged in, so the MDM should retry). Every step prints `[gitai-rollout] <step>: ok|fail <detail>` and appends it to
`/var/log/gitai-rollout.log` (macOS, Linux) or `C:\ProgramData\gitai\rollout.log` (Windows). Tokens are never logged.
`GITAI_RELEASE_BASE_URL` overrides where the upstream login-start scripts are downloaded from (default
`https://github.com/git-ai-project/git-ai/releases/download`), for mirrors.

## Which script

| Platform | Script | Runs as |
|---|---|---|
| macOS (Jamf, Intune) | `macos/install-gitai.sh` | root; acts for the console user |
| Windows (Intune) | `windows/install-gitai.ps1` | SYSTEM, in 64-bit PowerShell; acts for the logged-on user |
| Linux workstation | `linux/install-gitai.sh` | the developer, or root with `--user NAME` |
| WSL | `wsl/install-in-wsl.ps1` (runs the Linux script in each distro), see [wsl/README.md](wsl/README.md) | the developer, from Windows |
| Dev containers | `devcontainer/feature/` (feature `gitai-teams`), see [devcontainer/README.md](devcontainer/README.md) | root at image build |
| Remote boxes, Codespaces-style VMs | `linux/install-gitai.sh --env-tag remote`, see [remote/README.md](remote/README.md) | the developer or root |

Each script is self-contained (MDMs ship one file). Shared logic (argument checks, JSON merge, templates) is a
marked block copied into each script; `tests/test_static.sh` fails if the copies drift, or if the embedded templates
differ from `deploy/client-config`.

## What a script does, in order

1. Checks arguments (exit 2) and that `{base-url}/worker/releases` offers the pinned tag (exit 3).
2. Merges `~/.git-ai/config.json`: sets only `api_base_url`, `notes_backend` (`http`), `update_channel`, `disable_version_checks`,
   `disable_auto_updates` and `custom_attributes.gitai_env`; every other key stays. No API key is ever written (D28).
3. Installs git-ai from `{base-url}/worker/releases/latest/download/install.sh` (macOS and Linux) or `install.ps1` (Windows): the file is
   checked against the SHA-256 compiled into the kit before it runs. No install nonce is used (the developer signs in with the device flow).
4. Runs `git-ai install` (hooks), then registers the background service with upstream's login-start script for the pinned tag
   (downloaded from the release, SHA-256 checked): a LaunchAgent on macOS, a systemd user unit on Linux, a scheduled task on
   Windows. Where there is no systemd user manager (containers, some remote boxes), a guarded line in `~/.profile` starts
   `git-ai bg start --retry-secs 10` instead (`verify` reports it as `WARN`).
5. `helper` variant: downloads the helper, checks its SHA-256, installs it to `/usr/local/bin/gitai-otel-helper`
   (`C:\Program Files\gitai\gitai-otel-helper.exe` on Windows).
6. Writes the Claude Code managed settings: the `helper` or `pilot` template of `deploy/client-config/claude-code` with only the endpoint values
   substituted. An existing file is backed up to `managed-settings.json.bak-<timestamp>` and merged: other keys stay, our `env` keys and
   `otelHeadersHelper` are replaced, and the four content flags (`OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`,
   `OTEL_LOG_RAW_API_BODIES`, `OTEL_LOG_TOOL_CONTENT`) are forced to `"0"` (PRV-014). Switching variants removes the other variant's keys.
   The installers never switch on per-person views or any content flag.
7. macOS: shows one notification asking the user to sign in.

Re-running changes nothing when everything is in place (the merge compares parsed JSON; no backup is made on a no-op), so the
scripts are safe to run from the MDM on every check-in.

### Managed settings locations

| OS | Path |
|---|---|
| macOS | `/Library/Application Support/ClaudeCode/managed-settings.json` |
| Linux and WSL | `/etc/claude-code/managed-settings.json` |
| Windows | `C:\Program Files\ClaudeCode\managed-settings.json` (the legacy `C:\ProgramData\ClaudeCode` path is not read) |

Verified on 2026-12-04 against Claude Code's documentation, https://code.claude.com/docs/en/managed-settings ("Deploy a managed settings file"
and the file-based delivery list). Variable names: https://code.claude.com/docs/en/monitoring-usage (see `deploy/client-config/README.md`).

## Order of operations and the pilot

1. Server side: the api is up with the pinned version, the helper binaries are published (T19 `publish.sh`), for `pilot` the shared token is minted.
2. Run a script by hand on one machine per platform with `--dry-run`, then for real; run `verify` as the developer after signing in.
3. Push to the pilot group only (10 to 20 developers, OPS-017) through the MDM. Collect `verify` output from each machine (I6).
4. Widen the group. Re-push on every check-in; the scripts are idempotent.
5. Remove: `uninstall/{macos.sh,linux.sh,windows.ps1}` (below).

## Safety rules the scripts follow

- Root never writes inside a user's home: when run as root, every step that touches `~/.git-ai`, `config.json`, `~/.profile` or `~/.local/bin` runs as the user
  (`runuser` or `sudo -u`) with an explicit minimal environment (`env -i`; nothing inherited, so a stray `GIT_AI_LOCAL_BINARY` or `GIT_AI_RELEASE_TAG` has no effect).
  A symlink at `~/.git-ai`, `~/.git-ai/config.json` or `~/.profile` is refused with exit 4 (install and uninstall).
- Backups `managed-settings.json.bak-*` are mode 0600. `GITAI_ROLLOUT_LOG` must be a plain absolute path, else the default log path is used.
- `uninstall --purge` refuses an empty, `/`, `/home`, `/Users`, `/root`, `/var` or `/usr` home.
- The pinned hashes are copied from the release's own `SHA256SUMS` (it lists `install.sh`, `install.ps1` and the three login-start scripts). That file comes from the same
  origin as the assets, so it is an integrity check, not an independent trust anchor.

## Verify and uninstall

`verify.sh` (macOS, Linux, WSL, containers) and `verify.ps1` (Windows) print one `PASS`, `FAIL` or `WARN` line per check and exit 0 only when no
check failed. Checks: config values, `git-ai --version` equals the server's pinned version, signed in, background service registered, managed
settings (file, content flags, endpoint), the helper signed in (`helper` variant), and, only with `--e2e` (`-E2e`), end to end: a temporary repository with one commit must
produce a note on the server within 30 seconds. **`--e2e` creates data**: a commit in a repository with the made-up remote
`https://github.com/gitai-verify/verify-<pid>.git`, author `gitai-verify <gitai-verify@invalid>`, message `gitai-verify: synthetic commit (safe to ignore)`;
its note is uploaded under the developer's account. No repository the server knows contains that commit, so no repository metric counts it; it is one note row
(classified pending, then untracked) and the usual metrics events for one commit. Use it once per new machine, not from a scheduler. With no `--base-url` the expected server is taken from the managed settings, so a config pointing
elsewhere fails.

`uninstall/*` removes the background-service registration (upstream's `--uninstall`), our managed-settings keys, the helper, and with `--purge` (`-Purge`) also
the hooks, `~/.git-ai`, the managed-settings backups and the `~/.local/bin/git-ai` link (only if it points into `~/.git-ai`). Managed settings: a file the kit created
(marker `managed-settings.json.gitai-created`) loses our keys and goes when empty; a file that existed before gets the original value of each of our keys back from the
oldest backup; with neither marker nor backup our keys are removed, which is right only if nobody else set the same keys. Without `--purge`, `~/.git-ai` stays.

## Tests (run from the repo root)

| Command | Needs | Covers |
|---|---|---|
| `deploy/rollout/tests/test_static.sh` | nothing (uses the local `shellcheck` image if present) | syntax, shellcheck, drift between copies and `deploy/client-config`, argument errors (exit 2), the JSON merge, PowerShell text rules |
| `STACK_ID=<id> deploy/rollout/tests/test_linux_install.sh` | Docker, go-task, internet on first run (caches the release assets) | install, device login, `verify.sh` exit 0, idempotent re-run, four broken machines, helper variant, custom agent (OPS-023), uninstall, dry run |
| `deploy/rollout/tests/test_devcontainer.sh` | Docker, internet | the `gitai-teams` feature in a built image; uses the `devcontainer` CLI (pin `0.90.0`) when it is on PATH, else an equivalent `docker build` |

GitHub is not reachable from the test stack (G38); `tests/fake_release_server.py` stands in for it inside the test container.

## Tested on

| Machine | How | Result |
|---|---|---|
| Ubuntu 24.04 container (arm64), remote tag, pilot and helper variants | `tests/test_linux_install.sh` against the `t45` test stack, 2026-12-04 | installed, signed in, `verify.sh` exit 0, re-run no-op, four broken states each FAIL the right check |
| Ubuntu 24.04 image build | `tests/test_devcontainer.sh` (emulated feature install, not the CLI) | built; git-ai 1.7.7, `gitai_env = devcontainer`, flags `0` |
| macOS laptop via Jamf or Intune | not run | to do during I6; argument handling only was exercised on a Mac |
| Windows laptop via Intune | not run | to do during I6 (no Windows machine, no PowerShell in the build environment) |
| WSL distro | not run | to do during I6 |
| Remote Linux box | not run | the container test is the nearest evidence |

## Known limits

- Windows and macOS scripts are untested end to end; Windows scripts were also not run through PSScriptAnalyzer.
- macOS needs `python3` (no `osascript` fallback for the JSON merge).
- A pilot token or a helper command with a space (`C:\Program Files`) is quoted for Claude Code, which is unverified on Windows
  (docs/questions/T45-q2.md).
- `OTEL_EXPORTER_OTLP_HEADERS` carries the shared token as plain text in `managed-settings.json` (mode 0644): that is the pilot design (D51). Prefer `helper`.

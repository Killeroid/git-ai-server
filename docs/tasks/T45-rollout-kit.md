# T45 — Rollout kit: MDM packaging, install guidance

> Incorporates 09 §10 amendments: A6, F6, G27, G38, G39, G40, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M8 |
| Wave | 7 |
| Size | S |
| Depends on | T19, T20 |
| Blocks | – (I6 uses the kit for the pilot) |
| Implements | OPS-023, CMP-010, OPS-011 (partly: MDM side), OPS-012, OPS-013, OPS-014, OPS-015, PRV-014 (partly: content flags enforced on machines) |
| Branch | `task/T45-rollout-kit` |

**Goal:** One MDM script per platform that installs the pinned git-ai pointed at our server, starts its background service, writes Claude Code managed settings with content logging off, and installs the OTel helper; plus setups for WSL, devcontainers and remote boxes, and a verification script.

**Done when:** every box in "Definition of done" is ticked; in short: `shellcheck -S warning deploy/rollout/**/*.sh` and the PowerShell analyser report nothing, `deploy/rollout/tests/test_linux_install.sh` exits 0 (including the re-run no-op check), and the devcontainer build test passes.

## Goal
IT can put a developer machine into a known-good state with one MDM script per platform: the pinned git-ai installed and pointed at our server, its background service started at login, Claude Code managed settings in place with content logging off, and the OTel helper installed. Developers then sign in twice (git-ai and the OTel helper). Environments MDM doesn't reach (WSL, devcontainers and remote dev boxes) get their own documented setup, and every install tags its environment. A verification script tells IT and the developer whether the machine is fully working.

## Read first
- SPECS.md §9 (CMP-008, CMP-009, CMP-010), §23 (OPS-011 to OPS-015), §18 (PRV-014), §8 (OTL-006 OTel helper).
- 09 §2, §7, §9, §10 A6, F6.
- 05 §0 F1 (config keys, precedence, no org-pushed config, HTTPS requirement), §2.4 (install nonce).
- 01 F7, F11 ("Coverage beyond laptops"); 02 D12, D28, D50, D51.
- T20 task file "Interfaces you provide" (template paths) and "Hand-off notes"; T19 task file "Interfaces you provide" (helper commands) and "Hand-off notes".
- Upstream `mdm/README.md` and scripts in `mdm/{macos,linux,windows}/` at the pinned commit (`git clone https://github.com/git-ai-project/git-ai && git -C git-ai checkout cb36be43183841dfb378921eeb167469732667ce`).

## Context
- **git-ai has no org-pushed config** (05 §0 F1). Rollout = write `~/.git-ai/config.json` per user, install the binary per user (it lives in `~/.git-ai/bin`), and let the user sign in with `git-ai login` (device flow, browser). The config file's `api_base_url` beats the env var; HTTPS only. No shared git-ai API key goes on laptops (D28).
- **Install script**: our server serves the version-pinned upstream script at `{BASE}/worker/releases/latest/download/install.sh` (T20; every channel offers only `GITAI_PINNED_VERSION`, CMP-004). It installs to `~/.git-ai/bin/git-ai`, creates `~/.local/bin/git-ai`, runs `git-ai install-hooks --env` (adds PATH entries and agent hooks), and, when run as root with `INSTALL_USER` set, hands file ownership to that user. Windows: `install.ps1`, no install-nonce support.
- **Upstream MDM login-start scripts** register `git-ai bg start --retry-secs 10` at login (macOS LaunchAgent `com.usegitai.bg`, Linux systemd user unit `git-ai-bg.service`, Windows Scheduled Task). Contract: `install-login-start [install] [--env KEY=VALUE]... [--bin PATH] [--no-start]` and `--uninstall`; `.sh` scripts also take `--system`. Run them after git-ai is installed and `git-ai install` has run for the user. They are published as release assets `git-ai-login-start-{macos.sh,linux.sh,windows.ps1}` for each tag; download them from the pinned tag, not `latest`.
- **Claude Code managed settings** locations (verify against the current Claude Code docs and link them in the README): macOS `/Library/Application Support/ClaudeCode/managed-settings.json`, Linux and WSL `/etc/claude-code/managed-settings.json`, Windows the path given in the docs. Two variants from T20 (CMP-009): `pilot` (shared token header) and `helper` (`otelHeadersHelper`). The content flags `OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_RAW_API_BODIES` and `OTEL_LOG_TOOL_CONTENT` are `"0"` or absent (PRV-014).
- **OTel helper** (T19): binary `gitai-otel-helper`; `login` once per user; `headers` is what Claude Code runs; `status` exits 0 when signed in. Install to `/usr/local/bin/gitai-otel-helper` (macOS/Linux) or `C:\Program Files\gitai\gitai-otel-helper.exe`. The api serves the helper binaries at `{base-url}/downloads/gitai-otel-helper/<version>/<file>` with a `SHA256SUMS` file (OTL-019, 09 §10 G27); the installer takes that URL and the checksum as `--helper-url` and `--helper-sha256`.
- **Environment tag**: git-ai attaches `custom_attributes` from `config.json` to every metrics event (05 §0 F1, attribute position 30). Every installer sets `"custom_attributes": {"gitai_env": "<laptop|wsl|devcontainer|remote>"}`. Until the server reads it, coverage by environment groups by `client_installs.os` (09 §10 F6); the tag is stored for later use.
- Credentials are per environment: a WSL distro, a container and a remote box each need their own `git-ai login` and `gitai-otel-helper login`.

**Cost accounting, budgets and export (09 §10 G40, D67).** Add `deploy/rollout/custom-agents.md`: instrumenting an in-house agent with git-ai checkpoints from its write hooks and OTel through the proxy with source onboarding, tested with T09's fake agent. Implements OPS-023.

## You own
`deploy/rollout/` (09 §10 A6):
```
README.md                      # overview, order of operations, what IT needs (base URL, settings variant, helper URL)
USER-GUIDE.md                  # developer steps: sign in twice, verify, troubleshoot
common/config.json.tmpl        # T20's git-ai template + custom_attributes.gitai_env
macos/install-gitai.sh         # MDM (Jamf/Intune) script, runs as root
linux/install-gitai.sh         # root or per-user
windows/install-gitai.ps1      # Intune, runs as SYSTEM, acts for the logged-on user
wsl/install-in-wsl.ps1         # Windows side: runs the Linux script inside each WSL distro
wsl/README.md
devcontainer/feature/devcontainer-feature.json
devcontainer/feature/install.sh
devcontainer/README.md
remote/README.md               # remote dev boxes and Codespaces-style VMs
verify.sh                      # per-user check, macOS/Linux/WSL/containers
verify.ps1                     # Windows
uninstall/{macos.sh,linux.sh,windows.ps1}
tests/test_linux_install.sh    # container-based test
tests/test_devcontainer.sh     # devcontainer build test
```

## Interfaces you provide
- Every installer takes the same parameters (flags for `.sh`, named parameters for `.ps1`): `--base-url URL` (required, must start with `https://`), `--settings pilot|helper` (default `helper`), `--shared-token TOKEN` (required when `pilot`), `--env-tag laptop|wsl|devcontainer|remote` (default per script), `--helper-url URL` and `--helper-sha256 HEX` (required when `helper`; the URL is normally `{base-url}/downloads/gitai-otel-helper/<version>/<file>`, OTL-019, D56), `--dry-run`.
- Exit codes: 0 success; 2 bad arguments; 3 download or checksum failure; 4 install step failed. Every step logs one line `[gitai-rollout] <step>: ok|fail <detail>` to stdout and to `/var/log/gitai-rollout.log` (macOS/Linux) or `C:\ProgramData\gitai\rollout.log`.
- `verify.sh` and `verify.ps1` output one line per check, `PASS`, `FAIL` or `WARN`, and exit 0 only if no `FAIL`.

## Interfaces you consume
- T20: `GET {BASE}/worker/releases` (to read the pinned tag), `{BASE}/worker/releases/latest/download/install.sh` and `install.ps1`, templates in `deploy/client-config/` (git-ai config and the two managed-settings variants).
- T19: helper binaries built by `tools/otel-helper/build.sh` and served by the api at `{PUBLIC_BASE_URL}/downloads/gitai-otel-helper/<version>/<file>` (OTL-019, 09 §10 G27).
- T11: `POST /v1/device/{user_code}/approve` (session) for the non-interactive login in the Linux test, through the dev-login session as T09's fixtures do.
- Upstream release assets for the pinned tag: `https://github.com/git-ai-project/git-ai/releases/download/<tag>/git-ai-login-start-<platform>.<ext>`. The download base is configurable (`GITAI_RELEASE_BASE_URL`, default `https://github.com/git-ai-project/git-ai/releases/download`). In the test profile egress is blocked (09 §10 G38), so the installer test sets it to `mock-github`, which serves the pinned assets from an add-only route file you write, `tests/mock-github/routes/releases.py`, backed by files cached at build time under `tests/fixtures/releases/<tag>/` (09 §10 G39 item 15).

## Steps
1. Write `deploy/rollout/tests/test_linux_install.sh` first (see "Tests to write"); it fails until the Linux installer exists.
2. **Resolve the pinned tag at install time**: `curl -fsS {BASE}/worker/releases | python3 -c 'import json,sys;print(json.load(sys.stdin)["channels"]["latest"]["version"])'` (fallback without Python: `sed`). Exit 3 if unreachable.
3. **macOS `install-gitai.sh`** (runs as root from MDM):
   1. Validate arguments (exit 2 on bad ones). Find the console user: `CONSOLE_USER=$(/usr/bin/stat -f%Su /dev/console)`; exit 4 if `root` or empty (no one logged in; MDM retries later).
   2. As the user (`su - "$CONSOLE_USER" -c '…'`): write `~/.git-ai/config.json` from `common/config.json.tmpl` (embed the template content in the script; substitute `API_BASE_URL` and `gitai_env`), mode 0644.
   3. As the user: `curl -fsSL {BASE}/worker/releases/latest/download/install.sh | bash`.
   4. As the user: `~/.git-ai/bin/git-ai install` (required before login-start, per upstream README).
   5. As the user: download `git-ai-login-start-macos.sh` for the pinned tag and run `sh git-ai-login-start-macos.sh install --env GIT_AI_API_BASE_URL={BASE}`.
   6. As root: write managed settings (the `helper` or `pilot` variant from T20, rendered with the base URL; embed the rendered JSON) to `/Library/Application Support/ClaudeCode/managed-settings.json`, owner root, mode 0644. If a file already exists, back it up to `managed-settings.json.bak-<timestamp>` and merge: keep existing keys, overwrite only our `env` keys and `otelHeadersHelper`, and force the four content flags to `"0"`. Merge with `python3` if present, else `osascript -l JavaScript`.
   7. As root (`helper` variant): download the helper from `--helper-url`, verify its SHA-256 against `--helper-sha256` (exit 3 on mismatch), install to `/usr/local/bin/gitai-otel-helper` (mode 0755).
   8. As the user: show a notification (`osascript -e 'display notification "Open Terminal and run: git-ai login && gitai-otel-helper login" with title "git-ai Teams"'`).
   9. Idempotent: re-running changes nothing if everything is already in place (check version, config content, LaunchAgent presence, managed-settings content and helper checksum before acting).
4. **Linux `install-gitai.sh`**: same flow; per-user when run as a normal user, or `--user NAME` when run as root (`runuser -l NAME -c …`). Login-start uses `git-ai-login-start-linux.sh`. If `systemctl --user` isn't available (containers, some remote boxes), skip login-start and append `command -v git-ai >/dev/null && git-ai bg start --retry-secs 10 >/dev/null 2>&1 &` to the user's `~/.profile` once (guarded by a marker comment). Managed settings go to `/etc/claude-code/managed-settings.json` (needs root; when not root, print the exact command for IT and log `WARN`).
5. **Windows `install-gitai.ps1`** (Intune, as SYSTEM): find the logged-on user (`(Get-CimInstance Win32_ComputerSystem).UserName`); write `%USERPROFILE%\.git-ai\config.json` for that user; run the upstream `install.ps1` from `{BASE}/worker/releases/latest/download/install.ps1` as that user (a scheduled task with `-RunLevel Limited` that runs once; upstream requires a non-elevated user context); register login-start with `git-ai-login-start-windows.ps1`; write managed settings to the Windows managed-settings path; install the helper to `C:\Program Files\gitai\`. No install nonce on Windows.
6. **WSL** (`wsl/install-in-wsl.ps1`): run from the Windows user context; for each distro in `wsl.exe -l -q` (skip `docker-desktop*`), copy `linux/install-gitai.sh` into the distro and run `wsl.exe -d <distro> -u <defaultuser> -- bash -lc "bash /tmp/install-gitai.sh --base-url … --env-tag wsl …"`. WSL needs its own managed settings at `/etc/claude-code/managed-settings.json` inside the distro (needs sudo; if `sudo -n true` fails, print the command for the developer). The README explains: Claude Code and git used inside WSL are tracked only if installed inside WSL; Windows-side installs don't cover WSL repos.
7. **Devcontainer feature** (`devcontainer/feature/`): `devcontainer-feature.json` with id `gitai-teams`, version `1.0.0`, options `baseUrl` (string, required), `settingsVariant` (`helper` or `pilot`), `sharedToken` (string, default ""), `helperUrl`, `helperSha256`. `install.sh` (runs as root at build time): install git-ai for `_REMOTE_USER` with `INSTALL_USER=$_REMOTE_USER`, write config with `gitai_env=devcontainer`, write managed settings, install the helper. Document in the README:
   ```json
   "features": { "./gitai-teams": { "baseUrl": "https://gitai.example.com" } },
   "postStartCommand": "git-ai bg start --retry-secs 10 || true",
   "postAttachCommand": "git-ai whoami >/dev/null 2>&1 || echo 'Run: git-ai login && gitai-otel-helper login'"
   ```
   Credentials are not mounted from the host (sharing `~/.git-ai` between host and container would share the daemon's lock and local database). Developers sign in once per container; a rebuilt container needs a new sign-in. Say so plainly.
8. **Remote boxes** (`remote/README.md`): treat as Linux with `--env-tag remote`; device-flow login works over SSH (the URL opens on the developer's laptop browser). Refresh tokens last 90 days (IDN-019); after that the developer signs in again.
9. **`verify.sh`** checks, in order: `git-ai --version` equals the pinned tag (`WARN` if newer); `~/.git-ai/config.json` has the expected `api_base_url`, `notes_backend.kind == "http"` and a `gitai_env`, and no `api_key`; `git-ai whoami` exits 0 (signed in); the background service is registered (LaunchAgent, systemd unit or profile marker; `WARN` if only the profile fallback); the managed-settings file exists, every content flag is `"0"` or absent, and the endpoint matches; `helper` variant: `gitai-otel-helper status` exits 0; end to end: create a temp repo, make one commit, wait up to 30 s, then `GET {BASE}/worker/notes?commits=<sha>` with the access token from `~/.git-ai/internal/credentials` returns the note. `verify.ps1` mirrors it.
10. **Uninstall scripts**: run the upstream login-start `--uninstall`, remove our managed-settings keys (restore the backup if present), remove the helper, leave `~/.git-ai` unless `--purge`.
11. **README.md** for IT: parameter table, which script for which platform, the order of operations, how to roll out to a pilot group first, how the pinned version moves (nothing to do on clients: the next update check picks up the server's version), log locations, and a "Tested on" table. **USER-GUIDE.md**: the two sign-ins, how to run `verify.sh`, what to do when it fails.

## Rules and edge cases
- Never pass or store a shared git-ai API key on laptops (D28). Only the OTel pilot token may appear (managed-settings `pilot` variant).
- Never set any `OTEL_LOG_*` content flag to anything but `"0"`.
- Scripts are idempotent and safe to re-run from MDM on every check-in.
- If the developer already has a `~/.git-ai/config.json`, rewrite only `api_base_url`, `notes_backend`, `update_channel`, `disable_version_checks`, `disable_auto_updates` and `custom_attributes.gitai_env`; keep other keys.
- Shell scripts pass `shellcheck -S warning`; PowerShell passes `Invoke-ScriptAnalyzer -Severity Warning`.

## Tests to write
1. `shellcheck -S warning deploy/rollout/**/*.sh` → exit 0.
2. `docker run --rm -v "$PWD:/w" mcr.microsoft.com/powershell pwsh -c "Install-Module PSScriptAnalyzer -Force; Invoke-ScriptAnalyzer -Recurse /w/deploy/rollout -Severity Warning -EnableExit"` → exit 0.
3. `deploy/rollout/tests/test_linux_install.sh`: start the compose test stack (`task stack:test`); run `ubuntu:24.04` on the same network with the mkcert CA trusted and a user `dev`; run `linux/install-gitai.sh --base-url $BASE --settings pilot --shared-token <minted with `node server/packages/api/dist/main.js mint-otel-token --shared --days 1`, T19> --env-tag remote --user dev`; assert exit 0; then perform `git-ai login` non-interactively by approving the device code through `POST /v1/device/{user_code}/approve` with a dev-login session; run `verify.sh` as `dev` → exit 0.
4. Same script, second part: run the installer again → every step logs `ok` and no file changes (compare `sha256sum` of config and managed settings before and after).
5. Same script, third part: break the machine four ways (sign out, wrong base URL in config, delete managed settings, set `OTEL_LOG_USER_PROMPTS` to `"1"`) → `verify.sh` prints `FAIL` for the right check and exits non-zero each time.
6. `deploy/rollout/tests/test_devcontainer.sh`: `npx @devcontainers/cli build` of a sample `.devcontainer` using the local feature → build succeeds; inside, `git-ai --version` equals the pinned tag and `config.json` has `gitai_env = devcontainer`.
7. Manual checklist (record in the README "Tested on" table): one macOS laptop via Intune or Jamf, one Windows laptop via Intune, one WSL distro, one remote Linux box. Each ends with `verify` passing.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass: tests 1 and 2 exit 0; `deploy/rollout/tests/test_linux_install.sh` exits 0 (tests 3–5); `deploy/rollout/tests/test_devcontainer.sh` exits 0 (test 6).
- [ ] Test 7 has at least the macOS and Linux rows filled (Windows and WSL may be completed during I6; say so in the hand-off).
- [ ] The README states the managed-settings paths with links to the Claude Code docs used to verify them.
- [ ] 09 §9 checks pass.
- [ ] Hand-off notes filled in; PR description lists the Implements IDs and the PR's Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
- Hosting helper binaries (the api serves them from the `downloads` container, OTL-019; T19 publishes them). Building MDM packages in each MDM product's format beyond the scripts. Privacy notices and employee communications.

## Hand-off notes
- Resolved: the download route for `gitai-otel-helper` binaries is `/downloads/gitai-otel-helper/{version}/{file}` (OTL-019, 09 §10 G27).
- For T31 and the integrator: `gitai_env` (values `laptop`, `wsl`, `devcontainer`, `remote`) is carried in metrics event attributes (position 30) and stored with the raw event; per 09 §10 F6 coverage currently groups by `client_installs.os`.
- For I6: run the pilot group through the macOS and Windows scripts first; collect `verify` output from each pilot machine.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- This task has no Rust or server code. The only edits for the TypeScript edition are the amendment line, the evidence wording and the `mint-otel-token` command in test 3, which is a subcommand of `node server/packages/api/dist/main.js` (see the note in I2: 09 does not list it among the `main.ts` subcommands; suggested default: T19 provides it with the same flags).
- `test_devcontainer.sh` uses `npx @devcontainers/cli`; this is a test-time tool, not a project dependency (09 §10.8 TS7).
- **Audit 2026-12-02: RESOLVED.** `mint-otel-token` is listed in 09 §5.0 as a `main.ts` subcommand owned by T19.

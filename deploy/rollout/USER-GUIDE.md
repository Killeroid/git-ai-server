# git-ai Teams: developer guide

IT has installed git-ai on your machine and pointed it at the team server. Two sign-ins are left, then a check.

## 1. Sign in twice

Open a new terminal (so the PATH change applies) and run:

```sh
git-ai login              # prints a code and opens the browser; approve it with your work account
gitai-otel-helper login   # the same for Claude Code telemetry (skip it if IT told you the shared-token variant is used)
```

Windows: use PowerShell. Sign-ins are per environment: a WSL distribution, a dev container and a remote box each need their own pair.
Refresh tokens last 90 days; after that run `git-ai login` again.

## 2. Check the machine

```sh
sh /path/to/deploy/rollout/verify.sh          # macOS, Linux, WSL, containers (IT may give you a copy)
powershell -File verify.ps1                   # Windows
# once on a new machine, add --e2e (-E2e on Windows): it makes one synthetic commit and looks for its note
```

One line per check. `PASS` is good, `WARN` is worth knowing, `FAIL` needs action. The script exits 0 only when nothing failed.
With `--e2e` the last check makes a throw-away commit in a temporary folder (remote `github.com/gitai-verify/...`, author `gitai-verify`) and waits up to 30 seconds for the
server to have its note. That uploads one synthetic note under your account; no repository metric counts it. Nothing from your repositories is read. Without `--e2e` that
check prints a `WARN` and does nothing.

## When a check fails

| Check | What it means | What to do |
|---|---|---|
| `config-api-base-url` | `~/.git-ai/config.json` points somewhere other than the team server | Ask IT to re-run the install script (it fixes the file and keeps your other settings). |
| `config-notes-backend` | `notes_backend.kind` is not `http`: notes would stay local | Same. |
| `config-no-api-key` | A shared API key is stored in your config | Delete the `api_key` line and tell IT. |
| `git-ai-version` | Installed version differs from the server's pinned one | Ask IT to re-run the install script. `WARN` (newer) is harmless. |
| `git-ai-login` | Not signed in, or the sign-in expired | `git-ai login`. |
| `background-service` | Not registered at login. `WARN`: only the `~/.profile` fallback, so it starts in login shells | Ask IT to re-run the script. Start it by hand with `git-ai bg start`. |
| `managed-settings-file` | Claude Code's managed settings are missing | Ask IT (the file needs administrator rights). |
| `managed-settings-content-flags` | A content logging flag is not `"0"`: prompts or responses could be sent | Tell IT at once; re-running the install script resets it. |
| `managed-settings-endpoint` | Claude Code would send telemetry to another server | Ask IT. |
| `otel-helper` | The helper is missing or not signed in | `gitai-otel-helper login`. |
| `end-to-end` | The test commit produced no note | Run `git-ai bg status`; check you are signed in and on the network (VPN); run verify again. Then send IT the output. |

## Good to know

- Your code and prompts are not uploaded by this setup: attribution notes, metrics and Claude Code counters only. Content logging is off on the machine
  and cannot be switched on from a repository's own settings.
- Switching to a new laptop or rebuilding a container means signing in again.
- Log of the install (for IT): `/var/log/gitai-rollout.log` or `C:\ProgramData\gitai\rollout.log`.

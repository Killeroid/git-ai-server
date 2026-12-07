#!/usr/bin/env bash
# git-ai Teams rollout: remove what install-gitai.sh added, Linux and WSL (T45). Run as root with --user NAME.
#
#   linux.sh [--user NAME] [--purge] [--dry-run]
#
# Removes: the background-service registration, our keys from the Claude Code managed settings, the OTel helper.
# Managed settings: when the kit created the file (a marker file next to it says so) our keys are removed and the file
# goes if nothing else is left; when the file existed before the rollout, the oldest backup (the file as it was) gives
# back the original value of each of our keys; with neither marker nor backup our keys are removed, which is only right
# if nobody else set the same keys. Leaves ~/.git-ai (config, sign-in, local data) unless --purge, which also removes
# the hooks, git-ai itself, and the managed-settings backups. Everything inside the user's home runs as that user.
# Exit codes: 0 success, 2 bad arguments, 4 a step failed (a planted symlink in the home counts).
set -euo pipefail

PLATFORM="linux"
PIN_TAG="v1.7.7"
RELEASE_BASE_URL="${GITAI_RELEASE_BASE_URL:-https://github.com/git-ai-project/git-ai/releases/download}"
HELPER_PATH="/usr/local/bin/gitai-otel-helper"
PROFILE_MARKER="# gitai-rollout: start the git-ai background service (no systemd user manager here)"
USER_PATH="/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
if [[ "$PLATFORM" == macos ]]; then
  LOGIN_START_NAME="git-ai-login-start-macos.sh"
  LOGIN_START_SHA256="d7201100f01e121d2d8d64d4f7759d6ca21399d00c386357e2a7ac0d3fed422c"
  MANAGED_SETTINGS="/Library/Application Support/ClaudeCode/managed-settings.json"
else
  LOGIN_START_NAME="git-ai-login-start-linux.sh"
  LOGIN_START_SHA256="103008938742f03f67286058bf10ab5d0bee08d97fa93b7f519f8defbc797a0d"
  MANAGED_SETTINGS="/etc/claude-code/managed-settings.json"
fi
LOG_FILE="${GITAI_ROLLOUT_LOG:-/var/log/gitai-rollout.log}"
if [[ ! "$LOG_FILE" =~ ^/[A-Za-z0-9._/-]+$ || "$LOG_FILE" == *..* ]]; then
  LOG_FILE="/var/log/gitai-rollout.log"
fi

log() { # step, ok|fail|WARN, detail
  local line="[gitai-rollout] $1: $2 ${3:-}"
  printf '%s\n' "$line"
  printf '%s\n' "$line" >>"$LOG_FILE" 2>/dev/null || true
}
die() { # code, step, detail
  log "$2" fail "$3"
  exit "$1"
}
sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi
}

# Removes the two marker lines (and one blank line before them) from a profile file.
read -r -d '' PROFILE_PY <<'PYEOF' || true
import sys
path, marker = sys.argv[1:3]
lines = open(path, encoding="utf-8").read().split("\n")
out, skip = [], 0
for line in lines:
    if line == marker:
        skip = 2
        if out and out[-1] == "":
            out.pop()
    if skip:
        skip -= 1
        continue
    out.append(line)
open(path, "w", encoding="utf-8").write("\n".join(out))
PYEOF

# Takes our keys out of the managed settings (see the header for the three cases).
read -r -d '' SETTINGS_PY <<'PYEOF' || true
import glob, json, os, sys
path = sys.argv[1]
OURS = {"CLAUDE_CODE_ENABLE_TELEMETRY", "OTEL_METRICS_EXPORTER", "OTEL_LOGS_EXPORTER", "OTEL_EXPORTER_OTLP_PROTOCOL",
        "OTEL_EXPORTER_OTLP_ENDPOINT", "OTEL_EXPORTER_OTLP_HEADERS", "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE",
        "OTEL_METRICS_INCLUDE_REPOSITORY", "OTEL_LOG_USER_PROMPTS", "OTEL_LOG_ASSISTANT_RESPONSES",
        "OTEL_LOG_RAW_API_BODIES", "OTEL_LOG_TOOL_CONTENT", "CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS"}
marker = path + ".gitai-created"
data = json.load(open(path, encoding="utf-8"))
env = dict(data.get("env") or {})
original = None
backups = sorted(glob.glob(path + ".bak-*"))
if not os.path.exists(marker) and backups:
    original = json.load(open(backups[0], encoding="utf-8"))
original_env = (original or {}).get("env") or {}
for key in OURS:
    env.pop(key, None)
    if key in original_env:
        env[key] = original_env[key]
data.pop("env", None)
data.pop("otelHeadersHelper", None)
if original and "otelHeadersHelper" in original:
    data["otelHeadersHelper"] = original["otelHeadersHelper"]
if env:
    data["env"] = env
if data:
    with open(path, "w", encoding="utf-8") as f:
        f.write(json.dumps(data, indent=2) + "\n")
    print("pruned" if original is None else "restored the original values from " + os.path.basename(backups[0]))
else:
    os.remove(path)
    if os.path.exists(marker):
        os.remove(marker)
    print("removed")
PYEOF

DRY=0 PURGE=0 TARGET_USER=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --user) TARGET_USER="${2:-}"; shift 2 ;;
    --purge) PURGE=1; shift ;;
    --dry-run) DRY=1; shift ;;
    -h | --help) sed -n '2,15p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) die 2 args "unknown argument: $1" ;;
  esac
done
[[ "$(id -u)" -eq 0 ]] || die 2 args "run as root"
if [[ -z "$TARGET_USER" && "$PLATFORM" == macos ]]; then
  TARGET_USER="$(/usr/bin/stat -f%Su /dev/console 2>/dev/null || true)"
fi
[[ "$TARGET_USER" =~ ^[A-Za-z0-9._-]{1,64}$ && "$TARGET_USER" != root && "$TARGET_USER" != loginwindow ]] || die 2 args "--user NAME is required (a normal account)"
id "$TARGET_USER" >/dev/null 2>&1 || die 2 args "no such user: $TARGET_USER"
command -v python3 >/dev/null 2>&1 || die 4 prerequisites "python3 is required"
USER_HOME="$(python3 -c 'import pwd,sys;print(pwd.getpwnam(sys.argv[1]).pw_dir)' "$TARGET_USER")"
USER_UID="$(id -u "$TARGET_USER")"
# A home of "", "/" or a bare parent directory would make --purge dangerous.
case "$USER_HOME" in
  "" | / | /home | /Users | /root | /var | /usr) die 2 args "unsafe home directory '$USER_HOME' for $TARGET_USER" ;;
esac
[[ "$USER_HOME" == /* && -d "$USER_HOME" ]] || die 2 args "home directory '$USER_HOME' of $TARGET_USER is not an absolute existing path"

# Everything inside a user's home runs as that user with an explicit minimal environment; root never writes there.
run_as_user() {
  if [[ "$PLATFORM" == macos ]]; then
    /bin/launchctl asuser "$USER_UID" /usr/bin/sudo -u "$TARGET_USER" -H env -i HOME="$USER_HOME" USER="$TARGET_USER" \
      LOGNAME="$TARGET_USER" PATH="$USER_PATH" LANG=C.UTF-8 "$@"
  else
    runuser -u "$TARGET_USER" -- env -i HOME="$USER_HOME" USER="$TARGET_USER" LOGNAME="$TARGET_USER" PATH="$USER_PATH" LANG=C.UTF-8 \
      XDG_RUNTIME_DIR="/run/user/$USER_UID" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$USER_UID/bus" "$@"
  fi
}
for p in .git-ai .profile; do
  if run_as_user test -L "$USER_HOME/$p"; then die 4 symlink "refusing to continue: $USER_HOME/$p is a symlink"; fi
done
WORK="$(mktemp -d)"
chmod 0755 "$WORK"
trap 'rm -rf "$WORK"' EXIT
log args ok "user=$TARGET_USER purge=$PURGE dry_run=$DRY"

# 1. Background service: upstream's own --uninstall, then our ~/.profile fallback lines.
if [[ "$DRY" -eq 1 ]]; then
  log login-start ok "dry-run: would remove the background-service registration"
else
  if curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 120 -o "$WORK/login-start.sh" "$RELEASE_BASE_URL/$PIN_TAG/$LOGIN_START_NAME" &&
    [[ "$(sha256_of "$WORK/login-start.sh")" == "$LOGIN_START_SHA256" ]]; then
    run_as_user sh "$WORK/login-start.sh" --uninstall >/dev/null || log login-start WARN "upstream --uninstall reported an error"
    log login-start ok "upstream login-start removed"
  elif [[ "$PLATFORM" == macos ]]; then
    log login-start WARN "could not fetch the pinned login-start script; remove $USER_HOME/Library/LaunchAgents/com.usegitai.bg.plist by hand"
  else
    run_as_user rm -f "$USER_HOME/.config/systemd/user/git-ai-bg.service"
    log login-start WARN "could not fetch the pinned login-start script; removed the unit file directly"
  fi
  if run_as_user grep -qF "$PROFILE_MARKER" "$USER_HOME/.profile" 2>/dev/null; then
    run_as_user python3 -c "$PROFILE_PY" "$USER_HOME/.profile" "$PROFILE_MARKER"
    log profile ok "removed the start line from $USER_HOME/.profile"
  fi
fi

# 2. Managed settings (root-owned location).
if [[ "$DRY" -eq 1 ]]; then
  log managed-settings ok "dry-run: would remove our keys from $MANAGED_SETTINGS"
elif [[ -f "$MANAGED_SETTINGS" ]]; then
  result="$(python3 -c "$SETTINGS_PY" "$MANAGED_SETTINGS")" || die 4 managed-settings "cannot edit $MANAGED_SETTINGS"
  log managed-settings ok "$result"
else
  log managed-settings ok "no managed settings file"
fi

# 3. Helper.
if [[ "$DRY" -eq 1 ]]; then
  log helper ok "dry-run: would remove $HELPER_PATH"
else
  rm -f "$HELPER_PATH"
  log helper ok "removed $HELPER_PATH"
fi

# 4. --purge: hooks, git-ai, ~/.git-ai (as the user), and the managed-settings backups and marker (root-owned location).
if [[ "$PURGE" -eq 1 && "$DRY" -eq 0 ]]; then
  run_as_user "$USER_HOME/.git-ai/bin/git-ai" bg shutdown >/dev/null 2>&1 || true
  run_as_user "$USER_HOME/.git-ai/bin/git-ai" uninstall >/dev/null 2>&1 || log purge WARN "git-ai uninstall (hooks) reported an error"
  run_as_user rm -rf "$USER_HOME/.git-ai"
  # The ~/.local/bin entry is removed only when it is the symlink the installer made (into ~/.git-ai).
  run_as_user sh -c 'l="$HOME/.local/bin/git-ai"; if [ -L "$l" ]; then case "$(readlink "$l")" in "$HOME"/.git-ai/*) rm -f "$l" ;; esac; fi'
  rm -f -- "$MANAGED_SETTINGS".bak-* "$MANAGED_SETTINGS.gitai-created"
  log purge ok "removed $USER_HOME/.git-ai and the managed-settings backups"
else
  log purge ok "kept $USER_HOME/.git-ai (use --purge to remove it)"
fi
log complete ok "uninstalled"

#!/usr/bin/env bash
# git-ai Teams rollout: Linux, WSL, remote boxes (T45). Run as the developer, or as root with --user NAME.
#
#   install-gitai.sh --base-url https://gitai.example.com [--settings pilot|helper] [--shared-token TOKEN]
#                    [--env-tag laptop|wsl|devcontainer|remote] [--helper-url URL --helper-sha256 HEX]
#                    [--shared-token-stdin | GITAI_SHARED_TOKEN in the environment] [--user NAME] [--dry-run]
#
# Exit codes: 0 success, 2 bad arguments, 3 download or checksum failure, 4 install step failed.
# Safe to re-run: every step checks its result first and changes nothing when it is already in place.
set -euo pipefail

# The release this kit was written for (deploy/client-config/releases): the server must offer the same tag.
PIN_TAG="v1.7.7"
INSTALL_SH_SHA256="dfef83d01b276a94f3a99effa0bc34eb9df807a9494662b57f298c7efb53a5c0"
LOGIN_START_NAME="git-ai-login-start-linux.sh"
LOGIN_START_SHA256="103008938742f03f67286058bf10ab5d0bee08d97fa93b7f519f8defbc797a0d"
RELEASE_BASE_URL="${GITAI_RELEASE_BASE_URL:-https://github.com/git-ai-project/git-ai/releases/download}"
MANAGED_SETTINGS="/etc/claude-code/managed-settings.json"
HELPER_PATH="/usr/local/bin/gitai-otel-helper"
PROFILE_MARKER="# gitai-rollout: start the git-ai background service (no systemd user manager here)"

# BEGIN shared (identical in macos, linux and devcontainer scripts; tests/test_static.sh compares the copies)
LOG_FILE="${GITAI_ROLLOUT_LOG:-/var/log/gitai-rollout.log}"
# The log path is written as root: accept only a plain absolute path, else the default.
if [[ ! "$LOG_FILE" =~ ^/[A-Za-z0-9._/-]+$ || "$LOG_FILE" == *..* ]]; then
  LOG_FILE="/var/log/gitai-rollout.log"
fi
: "${USER_PATH:=/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin}"

log() { # step, ok|fail, detail
  local line="[gitai-rollout] $1: $2 ${3:-}"
  printf '%s\n' "$line"
  printf '%s\n' "$line" >>"$LOG_FILE" 2>/dev/null || true
}

die() { # code, step, detail
  log "$2" fail "$3"
  exit "$1"
}

sha256_of() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | cut -d' ' -f1
  else
    shasum -a 256 "$1" | cut -d' ' -f1
  fi
}

# Same rules as deploy/client-config/render.py: https only, plain host, optional port and path.
valid_base_url() {
  local url="$1" host port path label
  local -a labels segments
  [[ ${#url} -le 253 ]] || return 1
  [[ "$url" =~ ^https://([A-Za-z0-9.-]+)(:([0-9]{1,5}))?((/[A-Za-z0-9._~-]+)*)$ ]] || return 1
  host="${BASH_REMATCH[1]}" port="${BASH_REMATCH[3]}" path="${BASH_REMATCH[4]}"
  if [[ -n "$port" ]]; then
    ((10#$port >= 1 && 10#$port <= 65535)) || return 1
  fi
  [[ "$host" != .* && "$host" != *. && "$host" != *..* ]] || return 1
  IFS=. read -ra labels <<<"$host"
  for label in "${labels[@]}"; do
    [[ "$label" != -* && "$label" != *- ]] || return 1
  done
  IFS=/ read -ra segments <<<"${path#/}"
  for label in "${segments[@]}"; do
    [[ "$label" != "." && "$label" != ".." ]] || return 1
  done
  return 0
}

valid_choice() { # value, allowed...
  local v="$1"
  shift
  local a
  for a in "$@"; do [[ "$v" == "$a" ]] && return 0; done
  return 1
}

fetch() { # url, destination: HTTPS only, no redirect to another scheme
  curl -fsSL --proto '=https' --proto-redir '=https' --tlsv1.2 --max-time 180 -o "$2" "$1"
}

# Reads the pinned tag the server offers (T20: GET {base}/worker/releases).
server_pinned_tag() { # base_url
  curl -fsS --proto '=https' --tlsv1.2 --max-time 30 "$1/worker/releases" |
    python3 -c 'import json,sys;print(json.load(sys.stdin)["channels"]["latest"]["version"])'
}

# Merges a rendered template into a JSON file (config or managed settings); prints "changed" or "unchanged".
# Arguments: kind(config|settings) target template_file timestamp. Values come from GV_* variables.
read -r -d '' PYMERGE <<'PYEOF' || true
import json, os, re, sys, tempfile, shutil
kind, target, tmpl, stamp = sys.argv[1:5]
FLAGS = ["OTEL_LOG_USER_PROMPTS", "OTEL_LOG_ASSISTANT_RESPONSES", "OTEL_LOG_RAW_API_BODIES", "OTEL_LOG_TOOL_CONTENT"]
def sub(m):
    value = os.environ.get("GV_" + m.group(1))
    if value is None:
        sys.exit("no value for placeholder " + m.group(1))
    return json.dumps(value)[1:-1]
with open(tmpl, encoding="utf-8") as f:
    new = json.loads(re.sub(r"\{\{([A-Z0-9_]+)\}\}", sub, f.read()))
cur = None
if os.path.exists(target):
    try:
        with open(target, encoding="utf-8") as f:
            cur = json.load(f)
    except ValueError:
        sys.exit(target + " exists but is not valid JSON; fix or remove it")
    if not isinstance(cur, dict):
        sys.exit(target + " is not a JSON object")
out = dict(cur) if cur is not None else {}
if kind == "config":
    for key in ("api_base_url", "notes_backend", "update_channel", "disable_version_checks", "disable_auto_updates"):
        out[key] = new[key]
    attrs = out.get("custom_attributes")
    attrs = dict(attrs) if isinstance(attrs, dict) else {}
    attrs["gitai_env"] = new["custom_attributes"]["gitai_env"]
    out["custom_attributes"] = attrs
else:
    env = out.get("env")
    env = dict(env) if isinstance(env, dict) else {}
    if "OTEL_EXPORTER_OTLP_HEADERS" not in new["env"]:
        env.pop("OTEL_EXPORTER_OTLP_HEADERS", None)
    env.update(new["env"])
    for flag in FLAGS:
        env[flag] = "0"
    out["env"] = env
    if "otelHeadersHelper" in new:
        out["otelHeadersHelper"] = new["otelHeadersHelper"]
    else:
        out.pop("otelHeadersHelper", None)
if cur is not None and cur == out:
    print("unchanged")
    sys.exit(0)
directory = os.path.dirname(target)
if not os.path.isdir(directory):
    os.makedirs(directory, mode=0o755)
if kind == "settings" and cur is not None:
    backup = target + ".bak-" + stamp
    shutil.copy2(target, backup)
    os.chmod(backup, 0o600)
if kind == "settings" and cur is None:
    # Remember that the kit created this file, so uninstall can remove it instead of guessing.
    open(target + ".gitai-created", "w").close()
fd, tmp_path = tempfile.mkstemp(dir=directory, prefix=".gitai-rollout-")
with os.fdopen(fd, "w", encoding="utf-8") as f:
    f.write(json.dumps(out, indent=2) + "\n")
os.chmod(tmp_path, 0o644)
os.replace(tmp_path, target)
print("changed")
PYEOF

# Runs a command as the target user with an explicit minimal environment (nothing inherited: no GIT_AI_* overrides).
run_as_user() {
  if [[ "$(id -u)" -ne 0 ]]; then
    env -i HOME="$USER_HOME" USER="$TARGET_USER" LOGNAME="$TARGET_USER" PATH="$USER_PATH" LANG=C.UTF-8 \
      XDG_RUNTIME_DIR="/run/user/$USER_UID" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$USER_UID/bus" "$@"
  elif [[ "$(uname -s)" == Darwin ]]; then
    /usr/bin/sudo -u "$TARGET_USER" -H env -i HOME="$USER_HOME" USER="$TARGET_USER" LOGNAME="$TARGET_USER" PATH="$USER_PATH" LANG=C.UTF-8 "$@"
  else
    runuser -u "$TARGET_USER" -- env -i HOME="$USER_HOME" USER="$TARGET_USER" LOGNAME="$TARGET_USER" PATH="$USER_PATH" LANG=C.UTF-8 \
      XDG_RUNTIME_DIR="/run/user/$USER_UID" DBUS_SESSION_BUS_ADDRESS="unix:path=/run/user/$USER_UID/bus" "$@"
  fi
}

# Root never writes inside a user's home: a root run does that work as the user, and refuses a planted symlink.
refuse_symlinks() {
  local p
  for p in .git-ai .git-ai/config.json .profile; do
    if run_as_user test -L "$USER_HOME/$p"; then
      die 4 symlink "refusing to continue: $USER_HOME/$p is a symlink"
    fi
  done
}

# Writes the embedded template to a temp file and merges it into the target; echoes changed or unchanged.
# With a 4th argument (a user name) and root, the merge runs as that user (config.json lives in their home).
merge_json() { # kind target template_text asuser
  local tmpl result stamp
  stamp="$(date -u +%Y%m%dT%H%M%SZ)"
  tmpl="$(mktemp)"
  chmod 0644 "$tmpl"
  printf '%s\n' "$3" >"$tmpl"
  if [[ -n "${4:-}" && "$(id -u)" -eq 0 ]]; then
    result="$(run_as_user env GV_API_BASE_URL="${GV_API_BASE_URL:-}" GV_GITAI_ENV="${GV_GITAI_ENV:-}" python3 -c "$PYMERGE" "$1" "$2" "$tmpl" "$stamp")" || {
      rm -f "$tmpl"
      return 1
    }
  elif ! result="$(python3 -c "$PYMERGE" "$1" "$2" "$tmpl" "$stamp")"; then
    rm -f "$tmpl"
    return 1
  fi
  rm -f "$tmpl"
  printf '%s' "$result"
}

# The shared token should not be on a command line (process list): environment or stdin are preferred.
resolve_shared_token() { # 1 when it came from --shared-token
  if [[ -z "$SHARED_TOKEN" ]]; then
    SHARED_TOKEN="${GITAI_SHARED_TOKEN:-}"
  elif [[ "$1" == 1 ]]; then
    log args WARN "--shared-token puts the token in the process list; prefer GITAI_SHARED_TOKEN or --shared-token-stdin"
  fi
}

CONFIG_TEMPLATE='{
  "api_base_url": "{{API_BASE_URL}}",
  "notes_backend": { "kind": "http" },
  "update_channel": "latest",
  "disable_version_checks": false,
  "disable_auto_updates": false,
  "custom_attributes": { "gitai_env": "{{GITAI_ENV}}" }
}'

SETTINGS_HELPER_TEMPLATE='{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
    "OTEL_EXPORTER_OTLP_ENDPOINT": "{{API_BASE_URL}}/v1/otlp",
    "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE": "delta",
    "OTEL_METRICS_INCLUDE_REPOSITORY": "true",
    "OTEL_LOG_USER_PROMPTS": "0",
    "OTEL_LOG_ASSISTANT_RESPONSES": "0",
    "OTEL_LOG_RAW_API_BODIES": "0",
    "OTEL_LOG_TOOL_CONTENT": "0",
    "CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS": "1500000"
  },
  "otelHeadersHelper": "{{OTEL_HELPER_COMMAND}}"
}'

SETTINGS_PILOT_TEMPLATE='{
  "env": {
    "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
    "OTEL_METRICS_EXPORTER": "otlp",
    "OTEL_LOGS_EXPORTER": "otlp",
    "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
    "OTEL_EXPORTER_OTLP_ENDPOINT": "{{API_BASE_URL}}/v1/otlp",
    "OTEL_EXPORTER_OTLP_HEADERS": "Authorization=Bearer {{OTEL_SHARED_TOKEN}}",
    "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE": "delta",
    "OTEL_METRICS_INCLUDE_REPOSITORY": "true",
    "OTEL_LOG_USER_PROMPTS": "0",
    "OTEL_LOG_ASSISTANT_RESPONSES": "0",
    "OTEL_LOG_RAW_API_BODIES": "0",
    "OTEL_LOG_TOOL_CONTENT": "0"
  }
}'

# Shared by all install scripts: arguments that every installer accepts.
BASE_URL="" SETTINGS="helper" SHARED_TOKEN="" ENV_TAG="" HELPER_URL="" HELPER_SHA256=""
HELPER_COMMAND="/usr/local/bin/gitai-otel-helper headers"

validate_common() { # call after parsing
  valid_base_url "$BASE_URL" || die 2 args "--base-url must be https://host[:port][/path] without a trailing slash"
  valid_choice "$SETTINGS" pilot helper || die 2 args "--settings must be pilot or helper"
  valid_choice "$ENV_TAG" laptop wsl devcontainer remote || die 2 args "--env-tag must be laptop, wsl, devcontainer or remote"
  if [[ "$SETTINGS" == pilot ]]; then
    [[ ${#SHARED_TOKEN} -le 2048 && "$SHARED_TOKEN" =~ ^[A-Za-z0-9._~+/=-]+$ ]] || die 2 args "--shared-token is required with --settings pilot (letters, digits and ._~+/=- only)"
  else
    [[ ${#HELPER_URL} -le 500 && "$HELPER_URL" =~ ^https://[A-Za-z0-9._~:/?=%+@-]+$ ]] || die 2 args "--helper-url (https) is required with --settings helper"
    [[ "$HELPER_SHA256" =~ ^[A-Fa-f0-9]{64}$ ]] || die 2 args "--helper-sha256 (64 hex characters) is required with --settings helper"
    HELPER_SHA256="$(printf '%s' "$HELPER_SHA256" | tr 'A-F' 'a-f')"
  fi
}

# Renders and merges the managed settings file at $1 (owner root); echoes changed or unchanged.
write_managed_settings() { # path
  export GV_API_BASE_URL="$BASE_URL" GV_OTEL_HELPER_COMMAND="$HELPER_COMMAND" GV_OTEL_SHARED_TOKEN="$SHARED_TOKEN"
  if [[ "$SETTINGS" == pilot ]]; then
    merge_json settings "$1" "$SETTINGS_PILOT_TEMPLATE" ""
  else
    merge_json settings "$1" "$SETTINGS_HELPER_TEMPLATE" ""
  fi
}

# Installs the OTel helper binary from HELPER_URL after checking HELPER_SHA256; echoes changed or unchanged.
install_helper() { # destination
  local tmp
  if [[ -f "$1" && "$(sha256_of "$1")" == "$HELPER_SHA256" ]]; then
    printf unchanged
    return 0
  fi
  tmp="$(mktemp)"
  if ! fetch "$HELPER_URL" "$tmp"; then
    rm -f "$tmp"
    return 3
  fi
  if [[ "$(sha256_of "$tmp")" != "$HELPER_SHA256" ]]; then
    rm -f "$tmp"
    return 3
  fi
  install -m 0755 "$tmp" "$1" || {
    rm -f "$tmp"
    return 4
  }
  rm -f "$tmp"
  printf changed
}
# END shared

usage() {
  sed -n '2,10p' "$0" | sed 's/^# \{0,1\}//'
}

DRY=0 TOKEN_ARG=0
TARGET_USER="" USER_HOME="" ENV_TAG="laptop"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --base-url) BASE_URL="${2:-}"; shift 2 ;;
    --settings) SETTINGS="${2:-}"; shift 2 ;;
    --shared-token) SHARED_TOKEN="${2:-}"; TOKEN_ARG=1; shift 2 ;;
    --shared-token-stdin) IFS= read -r SHARED_TOKEN || true; shift ;;
    --env-tag) ENV_TAG="${2:-}"; shift 2 ;;
    --helper-url) HELPER_URL="${2:-}"; shift 2 ;;
    --helper-sha256) HELPER_SHA256="${2:-}"; shift 2 ;;
    --user) TARGET_USER="${2:-}"; shift 2 ;;
    --dry-run) DRY=1; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; die 2 args "unknown argument: $1" ;;
  esac
done
resolve_shared_token "$TOKEN_ARG"
validate_common
IS_ROOT=0
[[ "$(id -u)" -eq 0 ]] && IS_ROOT=1
if [[ "$IS_ROOT" -eq 1 ]]; then
  [[ "$TARGET_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ && "$TARGET_USER" != root ]] || die 2 args "run as root only with --user NAME (a normal account)"
  id "$TARGET_USER" >/dev/null 2>&1 || die 2 args "no such user: $TARGET_USER"
else
  [[ -z "$TARGET_USER" || "$TARGET_USER" == "$(id -un)" ]] || die 2 args "--user needs root"
  TARGET_USER="$(id -un)"
fi
command -v python3 >/dev/null 2>&1 || die 4 prerequisites "python3 is required (JSON merge)"
command -v curl >/dev/null 2>&1 || die 4 prerequisites "curl is required"
USER_HOME="$(python3 -c 'import pwd,sys;print(pwd.getpwnam(sys.argv[1]).pw_dir)' "$TARGET_USER")"
USER_UID="$(id -u "$TARGET_USER")"
refuse_symlinks
log args ok "user=$TARGET_USER env=$ENV_TAG settings=$SETTINGS dry_run=$DRY"

installed_version() {
  run_as_user "$USER_HOME/.git-ai/bin/git-ai" --version 2>/dev/null | head -n1 || true
}

WORK="$(mktemp -d)"
chmod 0755 "$WORK"
trap 'rm -rf "$WORK"' EXIT

# 1. The server must offer the tag this kit pins.
tag="$(server_pinned_tag "$BASE_URL" 2>/dev/null)" || die 3 pinned-tag "cannot read $BASE_URL/worker/releases"
[[ "$tag" == "$PIN_TAG" ]] || die 3 pinned-tag "server offers $tag but this kit pins $PIN_TAG; use the kit from the matching release"
log pinned-tag ok "$tag"

# 2. ~/.git-ai/config.json (before the install, so token exchanges use the same server).
if [[ "$DRY" -eq 1 ]]; then
  log config ok "dry-run: would merge $USER_HOME/.git-ai/config.json"
else
  export GV_API_BASE_URL="$BASE_URL" GV_GITAI_ENV="$ENV_TAG"
  result="$(merge_json config "$USER_HOME/.git-ai/config.json" "$CONFIG_TEMPLATE" "$TARGET_USER")" ||
    die 4 config "cannot write $USER_HOME/.git-ai/config.json"
  log config ok "$result"
fi

# 3. The pinned git-ai, from our server's copy of upstream's install.sh (checksum checked before it runs).
if [[ "$(installed_version)" == "${PIN_TAG#v}" ]]; then
  log install ok "git-ai ${PIN_TAG#v} already installed"
elif [[ "$DRY" -eq 1 ]]; then
  log install ok "dry-run: would install git-ai $PIN_TAG"
else
  fetch "$BASE_URL/worker/releases/latest/download/install.sh" "$WORK/install.sh" ||
    die 3 install "cannot download install.sh from $BASE_URL"
  [[ "$(sha256_of "$WORK/install.sh")" == "$INSTALL_SH_SHA256" ]] ||
    die 3 install "install.sh checksum differs from the pinned $PIN_TAG script"
  run_as_user bash "$WORK/install.sh" >/dev/null || die 4 install "install.sh failed"
  [[ "$(installed_version)" == "${PIN_TAG#v}" ]] || die 4 install "git-ai --version is not ${PIN_TAG#v} after install"
  log install ok "installed git-ai $PIN_TAG"
fi

# 4. Hooks (required before login-start, upstream mdm/README.md).
if [[ "$DRY" -eq 1 ]]; then
  log hooks ok "dry-run: would run git-ai install"
else
  run_as_user "$USER_HOME/.git-ai/bin/git-ai" install >/dev/null 2>&1 || die 4 hooks "git-ai install failed"
  log hooks ok "git-ai install"
fi

# 5. Background service at login: upstream's systemd user unit, or a guarded line in ~/.profile.
# The pinned login-start script is fetched and checked in both cases, so a tampered mirror is caught even where it is unused.
UNIT_FILE="$USER_HOME/.config/systemd/user/git-ai-bg.service"
user_manager_available() {
  run_as_user systemctl --user show-environment >/dev/null 2>&1
}
fetch_login_start() {
  fetch "$RELEASE_BASE_URL/$PIN_TAG/$LOGIN_START_NAME" "$WORK/login-start.sh" ||
    die 3 login-start "cannot download $LOGIN_START_NAME for $PIN_TAG"
  [[ "$(sha256_of "$WORK/login-start.sh")" == "$LOGIN_START_SHA256" ]] ||
    die 3 login-start "$LOGIN_START_NAME checksum differs from the pinned file"
}
if [[ "$DRY" -eq 1 ]]; then
  log login-start ok "dry-run: would register git-ai bg start at login"
elif user_manager_available; then
  if run_as_user grep -qF "GIT_AI_API_BASE_URL=$BASE_URL" "$UNIT_FILE" 2>/dev/null; then
    log login-start ok "systemd user unit already registered"
  else
    fetch_login_start
    run_as_user sh "$WORK/login-start.sh" install --env "GIT_AI_API_BASE_URL=$BASE_URL" >/dev/null ||
      die 4 login-start "login-start script failed"
    log login-start ok "registered systemd user unit"
  fi
else
  profile="$USER_HOME/.profile"
  if run_as_user grep -qF "$PROFILE_MARKER" "$profile" 2>/dev/null; then
    log login-start ok "profile fallback already present"
  else
    fetch_login_start
    # Appended by the user, never by root, so a symlinked profile cannot redirect a root write.
    run_as_user sh -c 'printf "\n%s\n%s\n" "$1" "$2" >>"$HOME/.profile"' sh "$PROFILE_MARKER" \
      'command -v git-ai >/dev/null && git-ai bg start --retry-secs 10 >/dev/null 2>&1 &' ||
      die 4 login-start "cannot append to $profile"
    log login-start ok "no systemd user manager: added the start line to $profile"
  fi
fi

# 5b. Claude Code managed settings and the helper binary need root.
if [[ "$SETTINGS" == helper ]]; then
  if [[ "$DRY" -eq 1 ]]; then
    log helper ok "dry-run: would install $HELPER_PATH"
  elif [[ "$IS_ROOT" -eq 1 ]]; then
    set +e
    result="$(install_helper "$HELPER_PATH")"
    rc=$?
    set -e
    [[ "$rc" -eq 0 ]] || die "$rc" helper "cannot download or verify the helper from $HELPER_URL"
    log helper ok "$result"
  else
    log helper WARN "not root: IT must install the helper to $HELPER_PATH (see deploy/rollout/README.md)"
  fi
fi
if [[ "$DRY" -eq 1 ]]; then
  log managed-settings ok "dry-run: would merge $MANAGED_SETTINGS"
elif [[ "$IS_ROOT" -eq 1 ]]; then
  result="$(write_managed_settings "$MANAGED_SETTINGS")" || die 4 managed-settings "cannot write $MANAGED_SETTINGS"
  log managed-settings ok "$result"
else
  log managed-settings WARN "not root: IT must run this script as root to write $MANAGED_SETTINGS"
fi

log complete ok "next: the developer runs 'git-ai login' and 'gitai-otel-helper login'"

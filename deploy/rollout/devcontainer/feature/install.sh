#!/usr/bin/env bash
# Dev Container Feature gitai-teams (T45): installs the pinned git-ai for the container's remote user at build time,
# points it at the team server, writes Claude Code managed settings with content logging off and installs the OTel helper.
# Options arrive as environment variables: BASEURL, SETTINGSVARIANT, SHAREDTOKEN, HELPERURL, HELPERSHA256.
# Exit codes: 0 success, 2 bad options, 3 download or checksum failure, 4 install step failed.
# Sign-in is not part of the image: the developer runs `git-ai login` and `gitai-otel-helper login` in each container.
set -euo pipefail

# The release this feature was written for (deploy/client-config/releases): the server must offer the same tag.
PIN_TAG="v1.7.7"
INSTALL_SH_SHA256="dfef83d01b276a94f3a99effa0bc34eb9df807a9494662b57f298c7efb53a5c0"
MANAGED_SETTINGS="/etc/claude-code/managed-settings.json"
HELPER_PATH="/usr/local/bin/gitai-otel-helper"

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

BASE_URL="${BASEURL:-}"
SETTINGS="${SETTINGSVARIANT:-helper}"
SHARED_TOKEN="${SHAREDTOKEN:-}"
HELPER_URL="${HELPERURL:-}"
HELPER_SHA256="${HELPERSHA256:-}"
ENV_TAG="devcontainer"
resolve_shared_token 0
validate_common

TARGET_USER="${_REMOTE_USER:-}"
[[ -n "$TARGET_USER" && "$TARGET_USER" != root && "$TARGET_USER" != automatic ]] ||
  die 2 args "the container needs a non-root remoteUser (set remoteUser or containerUser in devcontainer.json)"
[[ "$TARGET_USER" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]] || die 2 args "unexpected remote user name"
[[ "$(id -u)" -eq 0 ]] || die 4 args "features run as root at build time"
id "$TARGET_USER" >/dev/null 2>&1 || die 2 args "no such user: $TARGET_USER"

# curl and python3 are the only prerequisites; install them on Debian and Ubuntu bases when they are missing.
if ! command -v curl >/dev/null 2>&1 || ! command -v python3 >/dev/null 2>&1 || ! command -v update-ca-certificates >/dev/null 2>&1; then
  if command -v apt-get >/dev/null 2>&1; then
    apt-get update -qq && DEBIAN_FRONTEND=noninteractive apt-get install -y -qq --no-install-recommends ca-certificates curl python3 >/dev/null ||
      die 4 prerequisites "apt-get could not install curl and python3"
  else
    die 4 prerequisites "curl and python3 are required (only Debian and Ubuntu bases install them automatically)"
  fi
fi
command -v runuser >/dev/null 2>&1 || die 4 prerequisites "runuser (util-linux) is required"
USER_HOME="$(python3 -c 'import pwd,sys;print(pwd.getpwnam(sys.argv[1]).pw_dir)' "$TARGET_USER")"
USER_UID="$(id -u "$TARGET_USER")"
refuse_symlinks
log args ok "user=$TARGET_USER env=$ENV_TAG settings=$SETTINGS"

WORK="$(mktemp -d)"
chmod 0755 "$WORK"
trap 'rm -rf "$WORK"' EXIT

tag="$(server_pinned_tag "$BASE_URL" 2>/dev/null)" || die 3 pinned-tag "cannot read $BASE_URL/worker/releases"
[[ "$tag" == "$PIN_TAG" ]] || die 3 pinned-tag "server offers $tag but this feature pins $PIN_TAG; use the feature from the matching release"
log pinned-tag ok "$tag"

export GV_API_BASE_URL="$BASE_URL" GV_GITAI_ENV="$ENV_TAG"
result="$(merge_json config "$USER_HOME/.git-ai/config.json" "$CONFIG_TEMPLATE" "$TARGET_USER")" ||
  die 4 config "cannot write $USER_HOME/.git-ai/config.json"
log config ok "$result"

fetch "$BASE_URL/worker/releases/latest/download/install.sh" "$WORK/install.sh" ||
  die 3 install "cannot download install.sh from $BASE_URL"
[[ "$(sha256_of "$WORK/install.sh")" == "$INSTALL_SH_SHA256" ]] ||
  die 3 install "install.sh checksum differs from the pinned $PIN_TAG script"
run_as_user bash "$WORK/install.sh" >/dev/null || die 4 install "install.sh failed"
[[ "$(run_as_user "$USER_HOME/.git-ai/bin/git-ai" --version 2>/dev/null | head -n1)" == "${PIN_TAG#v}" ]] ||
  die 4 install "git-ai --version is not ${PIN_TAG#v} after install"
log install ok "installed git-ai $PIN_TAG"

run_as_user "$USER_HOME/.git-ai/bin/git-ai" install >/dev/null 2>&1 || die 4 hooks "git-ai install failed"
log hooks ok "git-ai install"

if [[ "$SETTINGS" == helper ]]; then
  set +e
  result="$(install_helper "$HELPER_PATH")"
  rc=$?
  set -e
  [[ "$rc" -eq 0 ]] || die "$rc" helper "cannot download or verify the helper from $HELPER_URL"
  log helper ok "$result"
fi
result="$(write_managed_settings "$MANAGED_SETTINGS")" || die 4 managed-settings "cannot write $MANAGED_SETTINGS"
log managed-settings ok "$result"

log complete ok "next: in the container, run 'git-ai login' and 'gitai-otel-helper login'"

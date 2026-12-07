#!/usr/bin/env bash
# Per-user check of a git-ai Teams machine: macOS, Linux, WSL, containers (T45).
#
#   verify.sh [--base-url URL] [--e2e]
#
# One line per check: PASS, FAIL or WARN, then the check name and a detail. Exit 0 only if nothing FAILed.
# Reads the server from the managed settings, then ~/.git-ai/config.json, unless --base-url is given. Never prints tokens.
#
# --e2e adds an end-to-end check and is OFF by default because it creates data on the server: one commit in a temporary
# repository (remote https://github.com/gitai-verify/verify-<pid>.git, which exists nowhere; author "gitai-verify
# <gitai-verify@invalid>", message "gitai-verify: synthetic commit (safe to ignore)") whose note is uploaded under your
# account. The commit is in no repository the server knows, so no repository metric counts it; it stays a note held for
# you (one note row and the usual metrics events for one commit). It is meant for a first check on a new machine.
set -uo pipefail

BASE_URL="" RUN_E2E=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --base-url) BASE_URL="${2:-}"; shift 2 ;;
    --e2e) RUN_E2E=1; shift ;;
    -h | --help) sed -n '2,8p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done

FAILED=0
report() { # PASS|FAIL|WARN name detail
  printf '%s %s %s\n' "$1" "$2" "${3:-}"
  [[ "$1" == FAIL ]] && FAILED=1
  return 0
}

GITAI_HOME="${HOME}/.git-ai"
GITAI_BIN="$GITAI_HOME/bin/git-ai"
[[ -x "$GITAI_BIN" ]] || GITAI_BIN="$(command -v git-ai || true)"
CONFIG="$GITAI_HOME/config.json"
case "$(uname -s)" in
  Darwin) MANAGED="/Library/Application Support/ClaudeCode/managed-settings.json" ;;
  *) MANAGED="/etc/claude-code/managed-settings.json" ;;
esac

if ! command -v python3 >/dev/null 2>&1; then
  report FAIL prerequisites "python3 is required"
  exit 1
fi
jq_py() { # file, python expression over d (the parsed JSON); prints the result, nothing on error
  python3 -c 'import json,sys
try:
    d = json.load(open(sys.argv[1]))
    v = eval(sys.argv[2], {"d": d})
    print("" if v is None else v)
except Exception:
    pass' "$1" "$2"
}

# The expected server: --base-url, else the managed settings endpoint (so a wrong config.json is caught), else config.json.
if [[ -z "$BASE_URL" && -f "$MANAGED" ]]; then
  endpoint="$(jq_py "$MANAGED" 'd["env"]["OTEL_EXPORTER_OTLP_ENDPOINT"]')"
  BASE_URL="${endpoint%/v1/otlp}"
fi

# 1. config.json
if [[ -f "$CONFIG" ]]; then
  cfg_url="$(jq_py "$CONFIG" 'd.get("api_base_url")')"
  if [[ -z "$BASE_URL" ]]; then
    BASE_URL="$cfg_url"
  fi
  if [[ -n "$cfg_url" && "$cfg_url" == "$BASE_URL" ]]; then
    report PASS config-api-base-url "$cfg_url"
  else
    report FAIL config-api-base-url "config has '${cfg_url:-nothing}', expected '${BASE_URL:-a server URL}'"
  fi
  if [[ "$(jq_py "$CONFIG" 'd["notes_backend"]["kind"]')" == http ]]; then
    report PASS config-notes-backend "http"
  else
    report FAIL config-notes-backend "notes_backend.kind must be http, or notes never reach the server"
  fi
  env_tag="$(jq_py "$CONFIG" 'd["custom_attributes"]["gitai_env"]')"
  if [[ -n "$env_tag" ]]; then
    report PASS config-env-tag "$env_tag"
  else
    report FAIL config-env-tag "custom_attributes.gitai_env is missing"
  fi
  if [[ "$(jq_py "$CONFIG" '"api_key" in d')" == True ]]; then
    report FAIL config-no-api-key "an api_key is stored; shared keys must not be on developer machines"
  else
    report PASS config-no-api-key "none"
  fi
else
  report FAIL config-api-base-url "$CONFIG does not exist"
fi

# 2. version equals the pinned tag the server offers
if [[ -z "$GITAI_BIN" ]]; then
  report FAIL git-ai-version "git-ai is not installed"
else
  have="$("$GITAI_BIN" --version 2>/dev/null | head -n1)"
  want=""
  if [[ -n "$BASE_URL" ]]; then
    want="$(curl -fsS --max-time 20 "$BASE_URL/worker/releases" 2>/dev/null |
      python3 -c 'import json,sys;print(json.load(sys.stdin)["channels"]["latest"]["version"])' 2>/dev/null || true)"
  fi
  want="${want#v}"
  if [[ -z "$want" ]]; then
    report WARN git-ai-version "installed ${have:-unknown}; the server's pinned version could not be read"
  elif [[ "$have" == "$want" ]]; then
    report PASS git-ai-version "$have"
  elif [[ "$(printf '%s\n%s\n' "$want" "$have" | sort -V | tail -n1)" == "$have" ]]; then
    report WARN git-ai-version "installed $have is newer than the server's $want"
  else
    report FAIL git-ai-version "installed ${have:-unknown}, the server pins $want"
  fi
fi

# 3. signed in
if [[ -n "$GITAI_BIN" ]] && "$GITAI_BIN" whoami >/dev/null 2>&1 && [[ -s "$GITAI_HOME/internal/credentials" ]]; then
  report PASS git-ai-login "signed in"
else
  report FAIL git-ai-login "not signed in: run git-ai login"
fi

# 4. background service registered
case "$(uname -s)" in
  Darwin)
    if [[ -f "$HOME/Library/LaunchAgents/com.usegitai.bg.plist" ]]; then
      report PASS background-service "LaunchAgent com.usegitai.bg"
    else
      report FAIL background-service "LaunchAgent com.usegitai.bg is not registered"
    fi
    ;;
  *)
    if [[ -f "$HOME/.config/systemd/user/git-ai-bg.service" || -f /etc/systemd/user/git-ai-bg.service ]]; then
      report PASS background-service "systemd user unit git-ai-bg.service"
    elif grep -qs "gitai-rollout: start the git-ai background service" "$HOME/.profile"; then
      report WARN background-service "only the ~/.profile fallback (no systemd user manager): starts at login shells"
    else
      report FAIL background-service "neither the systemd unit nor the ~/.profile fallback is present"
    fi
    ;;
esac

# 5. Claude Code managed settings
if [[ -f "$MANAGED" ]]; then
  report PASS managed-settings-file "$MANAGED"
  flags_bad="$(python3 -c 'import json,sys
d = json.load(open(sys.argv[1]))
env = d.get("env", {}) if isinstance(d, dict) else {}
bad = [k for k in ("OTEL_LOG_USER_PROMPTS", "OTEL_LOG_ASSISTANT_RESPONSES", "OTEL_LOG_RAW_API_BODIES", "OTEL_LOG_TOOL_CONTENT") if k in env and env[k] != "0"]
print(" ".join(bad))' "$MANAGED" 2>/dev/null || echo unreadable)"
  if [[ -z "$flags_bad" ]]; then
    report PASS managed-settings-content-flags "all off"
  else
    report FAIL managed-settings-content-flags "content flag(s) not \"0\": $flags_bad"
  fi
  endpoint="$(jq_py "$MANAGED" 'd["env"]["OTEL_EXPORTER_OTLP_ENDPOINT"]')"
  if [[ -n "$BASE_URL" && "$endpoint" == "$BASE_URL/v1/otlp" ]]; then
    report PASS managed-settings-endpoint "$endpoint"
  else
    report FAIL managed-settings-endpoint "'${endpoint:-nothing}', expected '$BASE_URL/v1/otlp'"
  fi
  helper_cmd="$(jq_py "$MANAGED" 'd.get("otelHeadersHelper")')"
else
  report FAIL managed-settings-file "$MANAGED does not exist"
  helper_cmd=""
fi

# 6. helper variant: the helper is installed and signed in
if [[ -n "${helper_cmd:-}" ]]; then
  helper_bin="${helper_cmd%% *}"
  if [[ -x "$helper_bin" ]] && "$helper_bin" status >/dev/null 2>&1; then
    report PASS otel-helper "signed in"
  else
    report FAIL otel-helper "$helper_bin status failed: install the helper and run gitai-otel-helper login"
  fi
fi

# 7. end to end: one commit in a temporary repository reaches the server as a note
if [[ "$RUN_E2E" -eq 0 ]]; then
  report WARN end-to-end "not run: add --e2e to commit once in a temporary repository and look for its note (creates one synthetic note)"
elif [[ -z "$GITAI_BIN" || -z "$BASE_URL" || ! -s "$GITAI_HOME/internal/credentials" ]]; then
  report FAIL end-to-end "needs git-ai installed, a server URL and a sign-in"
else
  token="$(jq_py "$GITAI_HOME/internal/credentials" 'd["access_token"]')"
  tmp="$(mktemp -d)"
  trap 'rm -rf "$tmp"' EXIT
  (
    cd "$tmp" &&
      export PATH="$GITAI_HOME/bin:$PATH" &&
      git init -q . &&
      git remote add origin "https://github.com/gitai-verify/verify-$$.git" &&
      printf 'verify %s\n' "$$" >file.txt &&
      git add file.txt &&
      git -c user.name=gitai-verify -c user.email=gitai-verify@invalid -c commit.gpgsign=false commit -q -m "gitai-verify: synthetic commit (safe to ignore)" &&
      "$GITAI_BIN" await --timeout 30 >/dev/null 2>&1
  ) >/dev/null 2>&1
  sha="$(git -C "$tmp" rev-parse HEAD 2>/dev/null || true)"
  found=""
  if [[ -n "$sha" ]]; then
    for _ in $(seq 1 15); do
      body="$(printf 'Authorization: Bearer %s\n' "$token" | curl -fsS --max-time 20 -H @- "$BASE_URL/worker/notes/?commits=$sha" 2>/dev/null || true)"
      if [[ -n "$body" ]] && python3 -c 'import json,sys;sys.exit(0 if json.loads(sys.argv[1]).get("notes") else 1)' "$body" 2>/dev/null; then
        found=1
        break
      fi
      sleep 2
    done
  fi
  if [[ -n "$found" ]]; then
    report PASS end-to-end "commit ${sha:0:12} produced a note on the server"
  else
    report FAIL end-to-end "no note for the test commit within 30 s (daemon not running, signed out, wrong server or blocked network)"
  fi
fi

exit "$FAILED"

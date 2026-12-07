#!/usr/bin/env bash
# T45 tests 1 and 2 plus the kit's consistency checks (no Docker, no network): syntax, shellcheck when present,
# the shared block is identical in the three installers, the embedded templates equal deploy/client-config's, the pinned
# constants equal the vendored release files, no content flag is ever not "0", no unverified `curl | sh`, the merge
# logic (existing keys kept, flags forced to 0, helper to pilot switch, idempotent), and the PowerShell scripts' rules.
#
#   deploy/rollout/tests/test_static.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
KIT="$(cd "$HERE/.." && pwd)"
ROOT="$(cd "$KIT/../.." && pwd)"
CLIENT="$ROOT/deploy/client-config"
INSTALLERS=("$KIT/linux/install-gitai.sh" "$KIT/macos/install-gitai.sh" "$KIT/devcontainer/feature/install.sh")
SCRIPTS=("${INSTALLERS[@]}" "$KIT/verify.sh" "$KIT/uninstall/linux.sh" "$KIT/uninstall/macos.sh" "$KIT/tests/test_linux_install.sh" "$KIT/tests/test_devcontainer.sh" "$HERE/test_static.sh")
PRODUCT=("${INSTALLERS[@]}" "$KIT/verify.sh" "$KIT/uninstall/linux.sh" "$KIT/uninstall/macos.sh") # shipped scripts, not tests
POWERSHELL=("$KIT/windows/install-gitai.ps1" "$KIT/wsl/install-in-wsl.ps1" "$KIT/verify.ps1" "$KIT/uninstall/windows.ps1")
TMP="$(mktemp -d "${TMPDIR:-/tmp}/t45-static.XXXXXX")"
trap 'rm -rf "$TMP"' EXIT

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
ok() { printf 'ok %s\n' "$*"; }
shared() { sed -n '/^# BEGIN shared/,/^# END shared/p' "$1"; }

# 1. syntax, and shellcheck at warning level when it is installed
for f in "${SCRIPTS[@]}"; do bash -n "$f" || fail "syntax error in $f"; done
ok "bash -n passes for ${#SCRIPTS[@]} scripts"
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck -S warning "${SCRIPTS[@]}" || fail "shellcheck reported warnings"
  ok "shellcheck -S warning: clean"
elif docker image inspect koalaman/shellcheck:stable >/dev/null 2>&1; then
  # Already-present image only (never pulled by this test). Paths are relative to the repo root, mounted read-only.
  rels=()
  for f in "${SCRIPTS[@]}"; do rels+=("${f#"$ROOT"/}"); done
  docker run --rm -v "$ROOT:/mnt:ro" -w /mnt koalaman/shellcheck:stable -S warning "${rels[@]}" || fail "shellcheck (docker image) reported warnings"
  ok "shellcheck -S warning (koalaman/shellcheck image): clean"
else
  printf 'SKIP shellcheck is not installed on this machine: only bash -n ran (documented limitation)\n'
fi
if command -v pwsh >/dev/null 2>&1; then
  pwsh -NoProfile -Command "Import-Module PSScriptAnalyzer -ErrorAction Stop; \$r = Invoke-ScriptAnalyzer -Path '$KIT' -Recurse -Severity Warning; \$r | Format-Table; if (\$r) { exit 1 }" ||
    fail "PSScriptAnalyzer reported warnings or is not installed"
  ok "Invoke-ScriptAnalyzer -Severity Warning: clean"
else
  printf 'SKIP pwsh is not installed on this machine: PowerShell scripts got only the text rules below (documented limitation)\n'
fi

# 2. the shared block is the same in all installers
for f in "${INSTALLERS[@]:1}"; do
  [[ "$(shared "${INSTALLERS[0]}")" == "$(shared "$f")" ]] || fail "shared block differs between ${INSTALLERS[0]} and $f"
done
[[ -n "$(shared "${INSTALLERS[0]}")" ]] || fail "no shared block found"
ok "the shared block is identical in the macOS, Linux and devcontainer installers"
[[ "$(shared "$KIT/windows/install-gitai.ps1")" == "$(shared "$KIT/uninstall/windows.ps1")" && -n "$(shared "$KIT/uninstall/windows.ps1")" ]] ||
  fail "the shared block differs between install-gitai.ps1 and uninstall/windows.ps1"
ok "the shared block is identical in the Windows install and uninstall scripts"

# 3. templates and pinned constants equal the vendored client-config files
python3 -I - "$KIT" "$CLIENT" <<'PY' || fail "embedded templates or constants differ from deploy/client-config"
import json, re, sys
from pathlib import Path
kit, client = Path(sys.argv[1]), Path(sys.argv[2])
block = (kit / "linux" / "install-gitai.sh").read_text()
def template(name):
    m = re.search(name + r"='(.*?)'\n", block, re.S)
    assert m, name
    return json.loads(m.group(1))
tmpl = lambda p: json.loads((client / p).read_text())
assert template("SETTINGS_HELPER_TEMPLATE") == tmpl("claude-code/managed-settings.helper.json.tmpl"), "helper settings (OPS-013)"
assert template("SETTINGS_PILOT_TEMPLATE") == tmpl("claude-code/managed-settings.pilot.json.tmpl"), "pilot settings (OPS-013)"
config = tmpl("git-ai/config.json.tmpl")
config["custom_attributes"] = {"gitai_env": "{{GITAI_ENV}}"}
assert template("CONFIG_TEMPLATE") == config, "git-ai config"
assert json.loads((kit / "common" / "config.json.tmpl").read_text()) == config, "common/config.json.tmpl"
pinned = (client / "releases" / "PINNED_VERSION").read_text().strip()
sums = dict(line.split()[::-1] for line in (client / "releases" / "SCRIPTS.sha256").read_text().splitlines())
for rel in ("linux/install-gitai.sh", "macos/install-gitai.sh", "devcontainer/feature/install.sh", "uninstall/linux.sh", "uninstall/macos.sh"):
    text = (kit / rel).read_text()
    assert f'PIN_TAG="{pinned}"' in text, f"{rel}: PIN_TAG is not {pinned}"
    if "INSTALL_SH_SHA256" in text:
        assert f'INSTALL_SH_SHA256="{sums["install.sh"]}"' in text, f"{rel}: install.sh hash"
login = {"linux": set(), "macos": set()}
for rel in ("linux/install-gitai.sh", "uninstall/linux.sh", "macos/install-gitai.sh", "uninstall/macos.sh"):
    for platform, digest in re.findall(r'LOGIN_START_NAME="git-ai-login-start-(\w+)\.sh"\s+LOGIN_START_SHA256="([0-9a-f]{64})"', (kit / rel).read_text()):
        login[platform].add(digest)
assert all(len(v) == 1 for v in login.values()), f"login-start hashes disagree: {login}"
ps = (kit / "windows" / "install-gitai.ps1").read_text()
assert pinned in ps and sums["install.ps1"] in ps, "install-gitai.ps1 pin or install.ps1 hash"
assert re.search(r"LoginStartSha256 = '([0-9a-f]{64})'", ps), "install-gitai.ps1 login-start hash"
PY
ok "embedded templates, pinned tag and script hashes equal deploy/client-config (OPS-013 AC1, CMP-010)"

# 3b. a pinned constant that is defined must be used (a hash nobody checks is worse than none)
for f in "${INSTALLERS[@]}" "$KIT/uninstall/linux.sh" "$KIT/uninstall/macos.sh"; do
  for name in INSTALL_SH_SHA256 LOGIN_START_SHA256 LOGIN_START_NAME RELEASE_BASE_URL PIN_TAG; do
    if grep -qE "^[[:space:]]*$name=" "$f" && [[ "$(grep -cE "[$]\{?$name" "$f")" -lt 1 ]]; then
      fail "$name is defined in $f but never used"
    fi
  done
done
for f in "${INSTALLERS[@]}"; do
  if grep -qE '^INSTALL_SH_SHA256=' "$f" && ! grep -qE '"\$INSTALL_SH_SHA256"' "$f"; then fail "INSTALL_SH_SHA256 is not compared in $f"; fi
done
for f in "$KIT/linux/install-gitai.sh" "$KIT/macos/install-gitai.sh"; do
  grep -qE '"\$LOGIN_START_SHA256"' "$f" || fail "LOGIN_START_SHA256 is not compared in $f"
done
for f in "$KIT/uninstall/linux.sh" "$KIT/uninstall/macos.sh"; do
  grep -qE '"\$LOGIN_START_SHA256"|== "\$LOGIN_START_SHA256"' "$f" || fail "LOGIN_START_SHA256 is not compared in $f"
done
ok "every pinned hash that is defined is compared before the file is used"

# 4. no content flag is ever set to anything but "0", and no shared API key is written
if grep -nE 'OTEL_LOG_(USER_PROMPTS|ASSISTANT_RESPONSES|RAW_API_BODIES|TOOL_CONTENT)"?[[:space:]]*[:=][[:space:]]*"?[^0"[:space:]]' "${PRODUCT[@]}" "${POWERSHELL[@]}" >"$TMP/flags.txt"; then
  cat "$TMP/flags.txt"; fail "a content flag is set to something other than 0 (PRV-014)"
fi
if grep -nE '"api_key"|GITAI_SERVICE_API_KEY|X-API-Key' "${INSTALLERS[@]}" "${POWERSHELL[0]}" | grep -v 'api_key" in d' >"$TMP/key.txt"; then
  cat "$TMP/key.txt"; fail "an installer mentions an API key (D28)"
fi
ok "PRV-014, D28: no content flag other than 0, no shared API key in the installers"

# 5. nothing runs downloaded text unchecked
if grep -nE 'curl[^|]*\|[[:space:]]*(ba)?sh|wget[^|]*\|[[:space:]]*(ba)?sh' "${PRODUCT[@]}" >"$TMP/pipe.txt"; then
  cat "$TMP/pipe.txt"; fail "curl piped into a shell"
fi
if grep -nEi 'Invoke-Expression|\biex\b' "${POWERSHELL[@]}" >"$TMP/iex.txt"; then
  cat "$TMP/iex.txt"; fail "Invoke-Expression in a PowerShell script"
fi
for f in "${POWERSHELL[@]}"; do
  grep -q 'Set-StrictMode -Version Latest' "$f" || fail "$f has no Set-StrictMode -Version Latest"
  grep -q "ErrorActionPreference = 'Stop'" "$f" || fail "$f does not stop on errors"
done
ok "no curl piped to a shell, no Invoke-Expression, PowerShell scripts use StrictMode and stop on errors"

# 6. argument errors exit 2 (the installers validate before they touch anything)
check2() { # description, command...
  local desc="$1" rc=0
  shift
  GITAI_ROLLOUT_LOG=/dev/null "$@" >/dev/null 2>&1 || rc=$?
  [[ "$rc" -eq 2 ]] || fail "$desc exits $rc, not 2"
}
for s in "$KIT/linux/install-gitai.sh" "$KIT/macos/install-gitai.sh"; do
  check2 "no arguments" bash "$s"
  check2 "http base URL" bash "$s" --base-url http://x.example.com --settings pilot --shared-token t
  check2 "trailing slash" bash "$s" --base-url https://x.example.com/ --settings pilot --shared-token t
  check2 "pilot without token" bash "$s" --base-url https://x.example.com --settings pilot
  check2 "helper without url" bash "$s" --base-url https://x.example.com --settings helper
  check2 "bad helper checksum" bash "$s" --base-url https://x.example.com --settings helper --helper-url https://h.example.com/x --helper-sha256 nothex
  check2 "bad env tag" bash "$s" --base-url https://x.example.com --settings pilot --shared-token t --env-tag mainframe
  check2 "unknown flag" bash "$s" --nope
done
# a token from the environment is accepted (the macOS script then stops at "not root", exit 4, after the argument checks)
rc=0
GITAI_ROLLOUT_LOG=/dev/null GITAI_SHARED_TOKEN=tok bash "$KIT/macos/install-gitai.sh" --base-url https://x.example.com --settings pilot >/dev/null 2>&1 || rc=$?
[[ "$rc" -eq 4 ]] || fail "a token from GITAI_SHARED_TOKEN exits $rc, not 4"
# a hostile log path falls back to the default instead of being written as root
out="$(GITAI_ROLLOUT_LOG='/tmp/../etc/x y' bash "$KIT/macos/install-gitai.sh" --base-url http://x 2>&1 || true)"
[[ -n "$out" && ! -e "/tmp/../etc/x y" ]] || fail "hostile log path handling"
BASEURL=https://x.example.com/../a SETTINGSVARIANT=pilot SHAREDTOKEN=t _REMOTE_USER=nobody check2 "feature dotdot" bash "$KIT/devcontainer/feature/install.sh"
ok "bad arguments exit 2 in every installer"

# 7. the merge: existing keys kept, flags forced to 0, variant switch, idempotent, backup only on change
# shellcheck disable=SC1090
source <(shared "$KIT/linux/install-gitai.sh")
export GV_API_BASE_URL=https://gitai.example.com GV_OTEL_HELPER_COMMAND="/usr/local/bin/gitai-otel-helper headers" GV_OTEL_SHARED_TOKEN=tok GV_GITAI_ENV=wsl
printf '{"api_key":"keep","custom_attributes":{"team":"x","gitai_env":"old"},"api_base_url":"https://old.example.com","extra":1}' >"$TMP/config.json"
[[ "$(merge_json config "$TMP/config.json" "$CONFIG_TEMPLATE" "")" == changed ]] || fail "config merge did not report a change"
[[ "$(merge_json config "$TMP/config.json" "$CONFIG_TEMPLATE" "")" == unchanged ]] || fail "config merge is not idempotent"
python3 -I - "$TMP/config.json" <<'PY' || fail "config merge result"
import json, sys
c = json.load(open(sys.argv[1]))
assert c["api_base_url"] == "https://gitai.example.com" and c["notes_backend"] == {"kind": "http"}
assert c["extra"] == 1 and c["api_key"] == "keep" and c["custom_attributes"] == {"team": "x", "gitai_env": "wsl"}
PY
printf '{"model":"x","env":{"FOO":"bar","OTEL_LOG_USER_PROMPTS":"1","OTEL_EXPORTER_OTLP_HEADERS":"Authorization=Bearer old"},"otelHeadersHelper":"old"}' >"$TMP/settings.json"
SETTINGS=helper HELPER_COMMAND="/usr/local/bin/gitai-otel-helper headers" write_managed_settings "$TMP/settings.json" >/dev/null
python3 -I - "$TMP/settings.json" <<'PY' || fail "settings merge result (helper)"
import json, sys
d = json.load(open(sys.argv[1]))
assert d["model"] == "x" and d["env"]["FOO"] == "bar"
assert d["env"]["OTEL_LOG_USER_PROMPTS"] == "0", "flag forced to 0 (PRV-014)"
assert "OTEL_EXPORTER_OTLP_HEADERS" not in d["env"]
assert d["otelHeadersHelper"] == "/usr/local/bin/gitai-otel-helper headers"
PY
[[ "$(ls "$TMP"/settings.json.bak-* | wc -l | tr -d ' ')" == 1 ]] || fail "expected one backup after the first change"
[[ "$(SETTINGS=helper write_managed_settings "$TMP/settings.json")" == unchanged ]] || fail "settings merge is not idempotent"
[[ "$(ls "$TMP"/settings.json.bak-* | wc -l | tr -d ' ')" == 1 ]] || fail "an unchanged run made a backup"
SETTINGS=pilot SHARED_TOKEN=tok write_managed_settings "$TMP/settings.json" >/dev/null
python3 -I - "$TMP/settings.json" <<'PY' || fail "settings merge result (pilot)"
import json, sys
d = json.load(open(sys.argv[1]))
assert "otelHeadersHelper" not in d and d["env"]["OTEL_EXPORTER_OTLP_HEADERS"] == "Authorization=Bearer tok"
PY
[[ -e "$TMP/settings.json.gitai-created" ]] && fail "the marker exists although the file was there before"
[[ "$( (stat -c %a "$TMP"/settings.json.bak-* 2>/dev/null || stat -f %Lp "$TMP"/settings.json.bak-*) | sort -u)" == 600 ]] || fail "backups are not mode 0600"
SETTINGS=helper write_managed_settings "$TMP/fresh-settings.json" >/dev/null
[[ -e "$TMP/fresh-settings.json.gitai-created" ]] || fail "no marker for a file the kit created"
printf 'not json' >"$TMP/bad.json"
if merge_json settings "$TMP/bad.json" "$SETTINGS_PILOT_TEMPLATE" "" >/dev/null 2>&1; then fail "a corrupt settings file was overwritten"; fi
ok "merge keeps other keys, forces the content flags to 0, switches variants, is idempotent and refuses corrupt files"

# 8. base URL rules (same as render.py)
for good in https://gitai.example.com https://gitai.example.com:8443 https://gitai.example.com/team https://gitai.localtest.me; do
  valid_base_url "$good" || fail "$good was refused"
done
for bad in http://gitai.example.com https://gitai.example.com/ https://-a.example.com https://a..example.com https://gitai.example.com:0 https://gitai.example.com:65536 \
  https://gitai.example.com/../x 'https://gitai.example.com/a b' 'https://user@gitai.example.com' 'https://gitai.example.com?x=1'; do
  valid_base_url "$bad" && fail "$bad was accepted"
done
ok "base URL validation matches deploy/client-config/render.py"
printf '\nALL PASSED\n'

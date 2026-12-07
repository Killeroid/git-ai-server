#!/usr/bin/env bash
# T45 test 3 to 5: the Linux installer and verify.sh against a real test stack (OPS-012, OPS-014, OPS-015, CMP-010,
# PRV-014). Needs Docker, go-task and internet for the first run (it caches the pinned release assets).
#
#   STACK_ID=t45 deploy/rollout/tests/test_linux_install.sh
#
# Part 1: install as `dev` (pilot variant, remote tag), sign in through the device flow, verify.sh exits 0.
# Part 2: run the installer again: every step ok, config and managed settings byte for byte unchanged.
# Part 3: break the machine (sign out, wrong URL, no managed settings, content flag on): verify.sh FAILs the right check.
# Part 3b: an in-house agent (T09 fake agent) following custom-agents.md gets a note on the server (OPS-023).
# Part 4: helper variant (checksum mismatch exits 3, then success). Part 5: uninstall. Part 6: bad arguments, dry run.
# GitHub is replaced inside the test container by fake_release_server.py (egress is blocked in the test stack, G38).
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
export STACK_ID="${STACK_ID:-t45}"
PROJECT="gitai-$STACK_ID"
NETWORK="${PROJECT}_gitai-internal"
CONTAINER="t45-linux-$$"
IMAGE="t45-rollout-test:1"
BASE="https://gitai.localtest.me"
PIN="$(tr -d '[:space:]' <"$ROOT/deploy/client-config/releases/PINNED_VERSION")"
CACHE="${T45_ASSET_CACHE:-${TMPDIR:-/tmp}/gitai-rollout-test-assets}"
PASS=0

say() { printf '== %s\n' "$*"; }
fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
ok() { PASS=$((PASS + 1)); printf 'ok %s\n' "$*"; }

cleanup() {
  if [[ "${T45_KEEP:-0}" == 1 ]]; then
    printf 'kept container %s\n' "$CONTAINER"
  else
    docker rm -f "$CONTAINER" >/dev/null 2>&1 || true
  fi
  if [[ "${T45_STOP_STACK:-0}" == 1 ]]; then
    (cd "$ROOT" && task stack:down >/dev/null 2>&1) || true
  fi
}
trap cleanup EXIT

ct() { docker exec -i "$CONTAINER" "$@"; }
as_dev() { docker exec -i -u dev -e HOME=/home/dev "$CONTAINER" "$@"; }
sha_in() { ct sha256sum "$@" | cut -d' ' -f1; }

install_cmd() { # extra args
  ct bash /rollout/linux/install-gitai.sh --base-url "$BASE" --user dev "$@"
}
exit_of() { # command...: prints the exit code, never fails
  local rc=0
  "$@" >/dev/null 2>&1 || rc=$?
  printf '%s' "$rc"
}

# ---- 0. release assets for the container's architecture (cached; checksums come from the pinned install.sh) -------
say "release assets $PIN"
case "$(docker run --rm "ubuntu:24.04" uname -m)" in
  aarch64) ARCH=arm64 ;;
  x86_64) ARCH=x64 ;;
  *) fail "unsupported container architecture" ;;
esac
mkdir -p "$CACHE/$PIN" "$CACHE/helper"
RELEASE_URL="https://github.com/git-ai-project/git-ai/releases/download/$PIN"
want="$(tr '|' '\n' < <(sed -n 's/^EMBEDDED_CHECKSUMS="\(.*\)"$/\1/p' "$ROOT/deploy/client-config/releases/install.sh") | awk -v f="git-ai-linux-$ARCH" '$2 == f {print $1}')"
[[ -n "$want" ]] || fail "no embedded checksum for git-ai-linux-$ARCH"
sum() { if command -v sha256sum >/dev/null; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }
if [[ ! -f "$CACHE/$PIN/git-ai-linux-$ARCH" || "$(sum "$CACHE/$PIN/git-ai-linux-$ARCH")" != "$want" ]]; then
  curl -fsSL -o "$CACHE/$PIN/git-ai-linux-$ARCH" "$RELEASE_URL/git-ai-linux-$ARCH"
fi
[[ "$(sum "$CACHE/$PIN/git-ai-linux-$ARCH")" == "$want" ]] || fail "git-ai-linux-$ARCH does not match the pinned checksum"
curl -fsSL -o "$CACHE/$PIN/git-ai-login-start-linux.sh" "$RELEASE_URL/git-ai-login-start-linux.sh"
printf '#!/bin/sh\ncase "$1" in status) exit 0 ;; headers) echo "{}" ;; esac\n' >"$CACHE/helper/gitai-otel-helper"
HELPER_SHA="$(sum "$CACHE/helper/gitai-otel-helper")"
ok "assets cached in $CACHE"

# ---- 1. the stack and the test machine -----------------------------------------------------------------------------
say "stack $PROJECT"
if ! docker ps --format '{{.Names}}' | grep -qx "$PROJECT-api-1"; then
  (cd "$ROOT" && task stack:test)
fi
docker network inspect "$NETWORK" >/dev/null 2>&1 || fail "network $NETWORK not found (is the stack up?)"
docker build -q -t "$IMAGE" -f "$HERE/Dockerfile.linux" "$HERE" >/dev/null
SHARED_TOKEN="$(docker exec "$PROJECT-api-1" node server/packages/api/dist/bin/mint-otel-token.js --shared --days 1)"
[[ "$SHARED_TOKEN" =~ ^[A-Za-z0-9._-]+$ ]] || fail "mint-otel-token printed something unexpected"

docker run -d --name "$CONTAINER" --network "$NETWORK" \
  --add-host github.com:127.0.0.1 --add-host mirror.test:127.0.0.1 \
  -v "$ROOT/deploy/compose/certs:/certs:ro" -v "$ROOT/deploy/rollout:/rollout:ro" -v "$CACHE:/cache:ro" -v "$ROOT/tests/e2e:/e2e:ro" -v "$ROOT/deploy/client-config/releases:/releases:ro" \
  "$IMAGE" sleep 3600 >/dev/null
ct bash -c '
  set -e
  cd /tmp
  openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 1 -subj /CN=t45-test-ca 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -keyout srv.key -out srv.csr -subj /CN=github.com 2>/dev/null
  printf "subjectAltName=DNS:github.com,DNS:mirror.test" >ext
  openssl x509 -req -in srv.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out srv.crt -days 1 -extfile ext 2>/dev/null
  cp ca.crt /usr/local/share/ca-certificates/t45-ca.crt
  cp /certs/rootCA.pem /usr/local/share/ca-certificates/t45-root.crt
  update-ca-certificates >/dev/null
  nohup python3 /rollout/tests/fake_release_server.py --cert srv.crt --key srv.key --assets /cache --helper /cache/helper >/tmp/fake-release.log 2>&1 &
  # three more servers for the negative tests: a server pinning another tag, a tampered install.sh, a tampered login-start
  mkdir -p /tmp/tampered/v1.7.7
  (cat /releases/install.sh; echo "# tampered") >/tmp/tampered/install.sh
  (cat /cache/v1.7.7/git-ai-login-start-linux.sh; echo "# tampered") >/tmp/tampered/v1.7.7/git-ai-login-start-linux.sh
  nohup python3 /rollout/tests/fake_release_server.py --cert srv.crt --key srv.key --assets /cache --helper /cache/helper --port 8443 --install-sh /releases/install.sh --pinned v9.9.9 >/tmp/fake-8443.log 2>&1 &
  nohup python3 /rollout/tests/fake_release_server.py --cert srv.crt --key srv.key --assets /cache --helper /cache/helper --port 8444 --install-sh /tmp/tampered/install.sh --pinned v1.7.7 >/tmp/fake-8444.log 2>&1 &
  nohup python3 /rollout/tests/fake_release_server.py --cert srv.crt --key srv.key --assets /tmp/tampered --helper /cache/helper --port 8445 >/tmp/fake-8445.log 2>&1 &
  for u in dev2 dev3 dev4 dev5; do useradd --create-home --shell /bin/bash "$u"; done
'
for _ in $(seq 1 20); do
  ct curl -fsS -o /dev/null "https://github.com/git-ai-project/git-ai/releases/download/$PIN/git-ai-login-start-linux.sh" 2>/dev/null && break
  sleep 0.5
done
ct curl -fsS "$BASE/healthz" >/dev/null || fail "the container cannot reach $BASE"
ok "test machine ready"

# ---- 1b. part 0: refusals (security) ---------------------------------------------------------------------------------
say "part 0: refusals and the non-root path"
rc="$(exit_of ct bash /rollout/linux/install-gitai.sh --base-url https://mirror.test:8443 --user dev5 --settings pilot --shared-token "$SHARED_TOKEN")"
[[ "$rc" -eq 3 ]] || fail "a server pinning another tag exits $rc, not 3"
ct test ! -e /home/dev5/.git-ai/bin/git-ai || fail "something was installed although the tag differs"
ok "CMP-010: a server offering another tag (v9.9.9) exits 3 and installs nothing"
rc="$(exit_of ct bash /rollout/linux/install-gitai.sh --base-url https://mirror.test:8444 --user dev5 --settings pilot --shared-token "$SHARED_TOKEN")"
[[ "$rc" -eq 3 ]] || fail "a tampered install.sh exits $rc, not 3"
ct test ! -e /home/dev5/.git-ai/bin/git-ai || fail "a tampered install.sh was run"
ok "a tampered install.sh exits 3 and is not run"
rc="$(exit_of docker exec -i -e GITAI_RELEASE_BASE_URL=https://mirror.test:8445/git-ai-project/git-ai/releases/download "$CONTAINER" \
  bash /rollout/linux/install-gitai.sh --base-url "$BASE" --user dev5 --settings pilot --shared-token "$SHARED_TOKEN")"
[[ "$rc" -eq 3 ]] || fail "a tampered login-start script exits $rc, not 3"
ct test ! -e /home/dev5/.profile || ct sh -c '! grep -q gitai-rollout /home/dev5/.profile' || fail "the profile was changed after a tampered login-start"
ok "a tampered login-start script exits 3 and nothing is registered"

ct sh -c 'mkdir /tmp/victim3 && ln -s /tmp/victim3 /home/dev3/.git-ai'
rc="$(exit_of ct bash /rollout/linux/install-gitai.sh --base-url "$BASE" --user dev3 --settings pilot --shared-token "$SHARED_TOKEN")"
[[ "$rc" -eq 4 ]] || fail "a symlinked ~/.git-ai exits $rc, not 4"
[[ -z "$(ct ls -A /tmp/victim3)" ]] || fail "root wrote through a planted ~/.git-ai symlink"
ct sh -c 'printf keep >/tmp/victim4 && rm -f /home/dev4/.profile && ln -s /tmp/victim4 /home/dev4/.profile'
rc="$(exit_of ct bash /rollout/linux/install-gitai.sh --base-url "$BASE" --user dev4 --settings pilot --shared-token "$SHARED_TOKEN")"
[[ "$rc" -eq 4 ]] || fail "a symlinked ~/.profile exits $rc, not 4"
[[ "$(ct cat /tmp/victim4)" == keep ]] || fail "root wrote through a planted ~/.profile symlink"
rc="$(exit_of ct bash /rollout/uninstall/linux.sh --user dev4 --purge)"
[[ "$rc" -eq 4 ]] || fail "uninstall with a symlinked ~/.profile exits $rc, not 4"
[[ "$(ct cat /tmp/victim4)" == keep ]] || fail "uninstall wrote through a planted symlink"
ok "planted symlinks (~/.git-ai to a directory, ~/.profile to a file) are refused with exit 4 by install and uninstall; the targets are untouched"
rc="$(exit_of ct bash /rollout/uninstall/linux.sh --user root)"
[[ "$rc" -eq 2 ]] || fail "uninstall --user root exits $rc, not 2"
ok "uninstall refuses root as the user"

out0="$(docker exec -i -u dev2 -e HOME=/home/dev2 -e GITAI_SHARED_TOKEN="$SHARED_TOKEN" "$CONTAINER" \
  bash /rollout/linux/install-gitai.sh --base-url "$BASE" --settings pilot --env-tag remote)" || fail "non-root install failed:\n$out0"
grep -q 'managed-settings: WARN' <<<"$out0" || fail "non-root run did not warn about the managed settings"
grep -q "$SHARED_TOKEN" <<<"$out0" && fail "the shared token was printed"
grep -q 'args: WARN' <<<"$out0" && fail "a token from the environment produced the argv warning"
ct test ! -e /etc/claude-code/managed-settings.json || fail "a non-root run wrote the managed settings"
[[ "$(docker exec -u dev2 -e HOME=/home/dev2 "$CONTAINER" /home/dev2/.git-ai/bin/git-ai --version | head -n1)" == "${PIN#v}" ]] || fail "non-root install: wrong version"
ok "the non-root path installs per user, takes the token from GITAI_SHARED_TOKEN and prints the exact IT step for the managed settings"

# ---- 2. part 1: install (pilot, remote), sign in, verify ----------------------------------------------------------
say "part 1: install"
out="$(printf '%s\n' "$SHARED_TOKEN" | install_cmd --settings pilot --shared-token-stdin --env-tag remote)" || fail "installer exited non-zero:\n$out"
printf '%s\n' "$out"
grep -q ': fail' <<<"$out" && fail "a step failed"
grep -Eq '^\[gitai-rollout\] complete: ok' <<<"$out" || fail "no complete line"
grep -q "$SHARED_TOKEN" <<<"$out" && fail "the shared token was printed"
[[ "$(as_dev /home/dev/.git-ai/bin/git-ai --version | head -n1)" == "${PIN#v}" ]] || fail "git-ai --version is not ${PIN#v}"
ok "OPS-012 CMP-010: git-ai ${PIN#v} installed"
as_dev python3 - <<'PY' || fail "config.json content"
import json
c = json.load(open("/home/dev/.git-ai/config.json"))
assert c["api_base_url"] == "https://gitai.localtest.me", c
assert c["notes_backend"]["kind"] == "http"
assert c["custom_attributes"]["gitai_env"] == "remote"
assert "api_key" not in c
PY
ok "OPS-012: config has the server URL, notes_backend http and gitai_env remote"
ct python3 - <<'PY' || fail "managed settings content"
import json
d = json.load(open("/etc/claude-code/managed-settings.json"))
env = d["env"]
for flag in ("OTEL_LOG_USER_PROMPTS", "OTEL_LOG_ASSISTANT_RESPONSES", "OTEL_LOG_RAW_API_BODIES", "OTEL_LOG_TOOL_CONTENT"):
    assert env[flag] == "0", flag  # PRV-014
assert env["OTEL_EXPORTER_OTLP_ENDPOINT"] == "https://gitai.localtest.me/v1/otlp"
assert env["OTEL_EXPORTER_OTLP_HEADERS"].startswith("Authorization=Bearer ")
assert "otelHeadersHelper" not in d
PY
ok "OPS-013 PRV-014: managed settings written, content flags 0"

say "part 1: device login"
EMAIL="dev-t45-$RANDOM$RANDOM@acme.test"
ct rm -f /tmp/login.out
docker exec -d -u dev -e HOME=/home/dev "$CONTAINER" bash -c '/home/dev/.git-ai/bin/git-ai login >/tmp/login.out 2>&1'
code=""
for _ in $(seq 1 40); do
  code="$(ct sh -c "grep -Eo '[BCDFGHJKLMNPQRSTVWXZ]{4}-[BCDFGHJKLMNPQRSTVWXZ]{4}' /tmp/login.out 2>/dev/null | head -n1" || true)"
  [[ -n "$code" ]] && break
  sleep 0.5
done
[[ -n "$code" ]] || fail "git-ai login printed no user code: $(ct cat /tmp/login.out)"
ct curl -fsS -c /tmp/jar -X POST "$BASE/auth/dev-login" -H 'X-Requested-With: gitai-web' \
  -H 'Content-Type: application/json' -d "{\"email\":\"$EMAIL\",\"role\":\"member\"}" >/dev/null
ct curl -fsS -b /tmp/jar -X POST "$BASE/v1/device/$code/approve" -H 'X-Requested-With: gitai-web' >/dev/null
for _ in $(seq 1 60); do
  ct grep -q 'Successfully logged in' /tmp/login.out 2>/dev/null && break
  sleep 1
done
ct grep -q 'Successfully logged in' /tmp/login.out || fail "login did not finish: $(ct cat /tmp/login.out)"
ok "OPS-012 AC2: device flow completed"

say "part 1: verify.sh"
vout="$(as_dev bash /rollout/verify.sh --e2e)" && vrc=0 || vrc=$?
printf '%s\n' "$vout"
[[ "$vrc" -eq 0 ]] || fail "verify.sh exited $vrc on a good machine"
grep -q '^FAIL' <<<"$vout" && fail "verify.sh printed FAIL on a good machine"
grep -q '^PASS end-to-end' <<<"$vout" || fail "end-to-end check did not pass"
ok "verify.sh exits 0 and the commit produced a note (OPS-015 AC1 for a remote box)"

# ---- 3. part 2: idempotent re-run -----------------------------------------------------------------------------------
say "part 2: re-run changes nothing"
before_cfg="$(sha_in /home/dev/.git-ai/config.json)"
before_set="$(sha_in /etc/claude-code/managed-settings.json)"
out2="$(install_cmd --settings pilot --shared-token "$SHARED_TOKEN" --env-tag remote)" || fail "second run exited non-zero"
printf '%s\n' "$out2"
grep -q ': fail' <<<"$out2" && fail "a step failed on the second run"
grep -q 'args: WARN --shared-token puts the token in the process list' <<<"$out2" || fail "no warning for --shared-token on the command line"
grep -q 'config: ok unchanged' <<<"$out2" || fail "config was not reported unchanged"
grep -q 'managed-settings: ok unchanged' <<<"$out2" || fail "managed settings were not reported unchanged"
[[ "$(sha_in /home/dev/.git-ai/config.json)" == "$before_cfg" ]] || fail "config.json changed on re-run"
[[ "$(sha_in /etc/claude-code/managed-settings.json)" == "$before_set" ]] || fail "managed settings changed on re-run"
[[ -z "$(ct sh -c 'ls /etc/claude-code/ | grep bak || true')" ]] || fail "a backup was made although nothing changed"
[[ "$(ct sh -c 'grep -c "gitai-rollout: start" /home/dev/.profile')" == 1 ]] || fail "the profile marker is not there exactly once"
ok "re-run: every step ok, config and managed settings unchanged"

# ---- 4. part 3: four broken machines --------------------------------------------------------------------------------
expect_fail() { # description, check name
  local o rc
  o="$(as_dev bash /rollout/verify.sh)" && rc=0 || rc=$?
  [[ "$rc" -ne 0 ]] || fail "$1: verify.sh exited 0"
  grep -q "^FAIL $2" <<<"$o" || fail "$1: no 'FAIL $2' in:\n$o"
  ok "$1: FAIL $2, exit $rc"
}
say "part 3: broken machines"
ct cp /home/dev/.git-ai/internal/credentials /tmp/credentials.bak
ct rm /home/dev/.git-ai/internal/credentials
expect_fail "signed out" git-ai-login
ct cp /tmp/credentials.bak /home/dev/.git-ai/internal/credentials
ct chown dev /home/dev/.git-ai/internal/credentials

ct cp /home/dev/.git-ai/config.json /tmp/config.bak
ct sed -i 's#https://gitai.localtest.me#https://wrong.example.com#' /home/dev/.git-ai/config.json
expect_fail "wrong base URL in config" config-api-base-url
ct cp /tmp/config.bak /home/dev/.git-ai/config.json
ct chown dev /home/dev/.git-ai/config.json

ct cp /etc/claude-code/managed-settings.json /tmp/settings.bak
ct rm /etc/claude-code/managed-settings.json
expect_fail "managed settings deleted" managed-settings-file
ct sh -c 'sed "s/\"OTEL_LOG_USER_PROMPTS\": \"0\"/\"OTEL_LOG_USER_PROMPTS\": \"1\"/" /tmp/settings.bak >/etc/claude-code/managed-settings.json'
expect_fail "content flag on" managed-settings-content-flags
# the installer puts it right again (PRV-014: forces the flag back to 0) and keeps a backup of what it replaced
install_cmd --settings pilot --shared-token "$SHARED_TOKEN" --env-tag remote >/dev/null
ct grep -q '"OTEL_LOG_USER_PROMPTS": "0"' /etc/claude-code/managed-settings.json || fail "installer did not reset the flag"
ct sh -c 'ls /etc/claude-code/managed-settings.json.bak-*' >/dev/null || fail "no backup of the replaced settings"
[[ "$(ct sh -c 'stat -c %a /etc/claude-code/managed-settings.json.bak-* | sort -u')" == 600 ]] || fail "backups are not mode 0600"
ok "PRV-014: re-running the installer resets a flipped content flag and keeps a backup"
as_dev bash /rollout/verify.sh >/dev/null || fail "verify.sh fails after the repair"
ok "verify.sh passes again after the repair"

# ---- 4b. custom agent guide (OPS-023) ---------------------------------------------------------------------------------
say "part 3b: an in-house agent following custom-agents.md (T09's fake agent)"
agent_out="$(as_dev python3 /rollout/tests/custom_agent_demo.py /e2e/lib/agent.py /home/dev/.git-ai/bin/git-ai)" || fail "custom agent demo failed"
agent_sha="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["sha"])' "$agent_out")"
agent_key="$(python3 -c 'import json,sys;print(json.loads(sys.argv[1])["session_key"])' "$agent_out")"
python3 -c 'import json,sys;sys.exit(0 if json.loads(sys.argv[1])["blame_names_agent"] else 1)' "$agent_out" || fail "git-ai blame does not name the agent"
agent_token="$(as_dev python3 -c 'import json;print(json.load(open("/home/dev/.git-ai/internal/credentials"))["access_token"])')"
agent_note=""
for _ in $(seq 1 15); do
  agent_note="$(ct curl -fsS -H "Authorization: Bearer $agent_token" "$BASE/worker/notes/?commits=$agent_sha" 2>/dev/null || true)"
  grep -q "$agent_key" <<<"$agent_note" && break
  sleep 2
done
grep -q "$agent_key" <<<"$agent_note" || fail "the server has no note naming the agent session for $agent_sha"
ok "OPS-023: the agent's commit has a note on the server with its session, and blame names the agent"

# ---- 5. part 4: helper variant, bad arguments, dry run -------------------------------------------------------------
say "part 4: helper variant"
rc=0
install_cmd --settings helper --env-tag remote --helper-url https://mirror.test/helper/gitai-otel-helper \
  --helper-sha256 "$(printf '0%.0s' $(seq 1 64))" >/dev/null 2>&1 || rc=$?
[[ "$rc" -eq 3 ]] || fail "wrong helper checksum exits $rc, not 3"
[[ ! -e "$(ct sh -c 'ls /usr/local/bin/gitai-otel-helper 2>/dev/null || true')" ]] || fail "helper installed despite a bad checksum"
ok "OPS-014: a helper with the wrong checksum exits 3 and installs nothing"
install_cmd --settings helper --env-tag remote --helper-url https://mirror.test/helper/gitai-otel-helper \
  --helper-sha256 "$HELPER_SHA" >/dev/null || fail "helper install failed"
[[ "$(sha_in /usr/local/bin/gitai-otel-helper)" == "$HELPER_SHA" ]] || fail "helper checksum after install"
ct python3 - <<'PY' || fail "helper managed settings"
import json
d = json.load(open("/etc/claude-code/managed-settings.json"))
assert d["otelHeadersHelper"] == "/usr/local/bin/gitai-otel-helper headers", d
assert "OTEL_EXPORTER_OTLP_HEADERS" not in d["env"], "static token must be gone with the helper variant"
assert d["env"]["OTEL_LOG_USER_PROMPTS"] == "0"
PY
vh="$(as_dev bash /rollout/verify.sh)" || fail "verify.sh after helper install:\n$vh"
grep -q '^PASS otel-helper' <<<"$vh" || fail "helper check missing"
ok "OPS-014: helper installed, wired through otelHeadersHelper, verify passes"

say "part 5: uninstall"
HELPER_ARGS=(--settings helper --env-tag remote --helper-url https://mirror.test/helper/gitai-otel-helper --helper-sha256 "$HELPER_SHA")
ct sh -c 'rm -f /etc/claude-code/managed-settings.json*; printf "{\"env\":{\"FOO\":\"bar\"},\"model\":\"x\"}" >/etc/claude-code/managed-settings.json'
install_cmd "${HELPER_ARGS[@]}" >/dev/null || fail "install over an existing managed settings file"
ct python3 - <<'PY' || fail "existing keys were not kept by the install"
import json
d = json.load(open("/etc/claude-code/managed-settings.json"))
assert d["model"] == "x" and d["env"]["FOO"] == "bar" and d["env"]["OTEL_LOG_USER_PROMPTS"] == "0", d
PY
ct sh -c 'ls /etc/claude-code/managed-settings.json.bak-*' >/dev/null || fail "no backup of the existing file"
ok "OPS-013: an existing managed settings file keeps its other keys and is backed up"
ct bash /rollout/uninstall/linux.sh --user dev >/dev/null || fail "uninstall failed"
ct python3 - <<'PY' || fail "uninstall left our keys or lost the others"
import json
assert json.load(open("/etc/claude-code/managed-settings.json")) == {"env": {"FOO": "bar"}, "model": "x"}
PY
[[ -z "$(ct sh -c 'ls /usr/local/bin/gitai-otel-helper 2>/dev/null || true')" ]] || fail "helper still installed"
[[ "$(ct sh -c 'grep -c "gitai-rollout: start" /home/dev/.profile || true')" == 0 ]] || fail "profile line still there"
ct test -x /home/dev/.git-ai/bin/git-ai || fail "git-ai was removed without --purge"
ct test -f /home/dev/.git-ai/config.json || fail "config was removed without --purge"
ct bash /rollout/uninstall/linux.sh --user dev >/dev/null || fail "second uninstall run failed"
ok "uninstall removes the helper, the service line and our keys, keeps ~/.git-ai; a second run is clean"
ct sh -c 'rm -f /etc/claude-code/managed-settings.json*'
install_cmd --settings pilot --shared-token "$SHARED_TOKEN" --env-tag remote >/dev/null || fail "reinstall"
ct bash /rollout/uninstall/linux.sh --user dev --purge >/dev/null || fail "uninstall --purge failed"
[[ -z "$(ct sh -c 'ls /etc/claude-code/managed-settings.json 2>/dev/null || true')" ]] || fail "managed settings left behind"
[[ -z "$(ct sh -c 'ls -A /etc/claude-code')" ]] || fail "backups or the marker survived --purge"
ct test ! -e /home/dev/.git-ai || fail "--purge kept ~/.git-ai"
ok "uninstall --purge removes managed settings and ~/.git-ai"

say "part 6: arguments and dry run"
rc=0; ct bash /rollout/linux/install-gitai.sh --base-url http://gitai.localtest.me --user dev --settings pilot --shared-token x >/dev/null 2>&1 || rc=$?
[[ "$rc" -eq 2 ]] || fail "http base URL exits $rc, not 2"
rc=0; ct bash /rollout/linux/install-gitai.sh --base-url "$BASE" --user dev --settings pilot >/dev/null 2>&1 || rc=$?
[[ "$rc" -eq 2 ]] || fail "pilot without token exits $rc, not 2"
rc=0; ct bash /rollout/linux/install-gitai.sh --base-url "$BASE" --user dev --settings pilot --shared-token x --env-tag mainframe >/dev/null 2>&1 || rc=$?
[[ "$rc" -eq 2 ]] || fail "bad env tag exits $rc, not 2"
ok "bad arguments exit 2"
ct rm -f /etc/claude-code/managed-settings.json /home/dev/.git-ai/config.json
dry="$(install_cmd --dry-run --settings pilot --shared-token "$SHARED_TOKEN" --env-tag laptop)" || fail "dry run failed"
grep -q 'dry-run' <<<"$dry" || fail "dry run printed no dry-run lines"
[[ ! -e "$(ct sh -c 'ls /etc/claude-code/managed-settings.json /home/dev/.git-ai/config.json 2>/dev/null || true')" ]] || fail "dry run wrote files"
ok "dry run changes nothing"

printf '\nALL PASSED (%s checks)\n' "$PASS"

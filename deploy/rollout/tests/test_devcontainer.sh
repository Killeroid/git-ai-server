#!/usr/bin/env bash
# T45 test 6: build a sample dev container that uses the local gitai-teams feature (OPS-015, CMP-010, PRV-014).
# Needs Docker and internet; uses the Dev Containers CLI when `devcontainer` is on PATH (a test-time tool, 09 section
# 10.8 TS7, not installed by this repo), else emulates a feature install with docker build. The build
# downloads the pinned git-ai binary from GitHub and apt packages. The team server is replaced by
# fake_release_server.py on this machine, reached from the build as host.docker.internal (Docker Desktop, OrbStack).
#
#   deploy/rollout/tests/test_devcontainer.sh
set -euo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT="$(cd "$HERE/../../.." && pwd)"
PIN="$(tr -d '[:space:]' <"$ROOT/deploy/client-config/releases/PINNED_VERSION")"
CLI_VERSION="0.90.0"
IMAGE="t45-devcontainer-test:1"
TMP="$(mktemp -d "${TMPDIR:-/tmp}/t45-dc.XXXXXX")"
SERVER_PID=""

fail() { printf 'FAIL: %s\n' "$*" >&2; exit 1; }
ok() { printf 'ok %s\n' "$*"; }
cleanup() {
  [[ -z "$SERVER_PID" ]] || kill "$SERVER_PID" 2>/dev/null || true
  docker image rm "$IMAGE" >/dev/null 2>&1 || true
  rm -rf "$TMP"
}
trap cleanup EXIT

PORT="$(python3 -c 'import socket;s=socket.socket();s.bind(("",0));print(s.getsockname()[1])')"
BASE="https://host.docker.internal:$PORT"

# A throw-away CA and a certificate for host.docker.internal; the sample image trusts the CA.
mkdir -p "$TMP/pki" "$TMP/helper" "$TMP/assets" "$TMP/ws/.devcontainer"
(
  cd "$TMP/pki"
  openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.crt -days 1 -subj /CN=t45-dc-ca 2>/dev/null
  openssl req -newkey rsa:2048 -nodes -keyout srv.key -out srv.csr -subj /CN=host.docker.internal 2>/dev/null
  printf 'subjectAltName=DNS:host.docker.internal' >ext
  openssl x509 -req -in srv.csr -CA ca.crt -CAkey ca.key -CAcreateserial -out srv.crt -days 1 -extfile ext 2>/dev/null
)
printf '#!/bin/sh\ncase "$1" in status) exit 0 ;; headers) echo "{}" ;; esac\n' >"$TMP/helper/gitai-otel-helper"
if command -v sha256sum >/dev/null; then HELPER_SHA="$(sha256sum "$TMP/helper/gitai-otel-helper" | cut -d' ' -f1)"; else HELPER_SHA="$(shasum -a 256 "$TMP/helper/gitai-otel-helper" | cut -d' ' -f1)"; fi

python3 "$HERE/fake_release_server.py" --cert "$TMP/pki/srv.crt" --key "$TMP/pki/srv.key" --assets "$TMP/assets" \
  --helper "$TMP/helper" --port "$PORT" --bind 0.0.0.0 --install-sh "$ROOT/deploy/client-config/releases/install.sh" \
  --pinned "$PIN" >"$TMP/server.log" 2>&1 &
SERVER_PID=$!
for _ in $(seq 1 20); do
  curl -fsS --cacert "$TMP/pki/ca.crt" --resolve "host.docker.internal:$PORT:127.0.0.1" "$BASE/worker/releases" >/dev/null 2>&1 && break
  sleep 0.5
done
curl -fsS --cacert "$TMP/pki/ca.crt" --resolve "host.docker.internal:$PORT:127.0.0.1" "$BASE/worker/releases" >/dev/null || fail "fake server did not start"

# The sample workspace: an Ubuntu image that trusts the test CA, and the feature copied in as ./gitai-teams.
cp -R "$ROOT/deploy/rollout/devcontainer/feature" "$TMP/ws/.devcontainer/gitai-teams"
cp "$TMP/pki/ca.crt" "$TMP/ws/.devcontainer/test-ca.crt"
cat >"$TMP/ws/.devcontainer/Dockerfile" <<'DOCKERFILE'
FROM ubuntu:24.04
RUN apt-get update \
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl git python3 \
    && rm -rf /var/lib/apt/lists/*
COPY test-ca.crt /usr/local/share/ca-certificates/t45-test-ca.crt
RUN update-ca-certificates
DOCKERFILE
cat >"$TMP/ws/.devcontainer/devcontainer.json" <<JSON
{
  "name": "t45 sample",
  "build": { "dockerfile": "Dockerfile" },
  "remoteUser": "ubuntu",
  "features": {
    "./gitai-teams": {
      "baseUrl": "$BASE",
      "settingsVariant": "helper",
      "helperUrl": "$BASE/helper/gitai-otel-helper",
      "helperSha256": "$HELPER_SHA"
    }
  }
}
JSON

if command -v devcontainer >/dev/null 2>&1; then
  devcontainer build --workspace-folder "$TMP/ws" --image-name "$IMAGE" >"$TMP/build.log" 2>&1 ||
    { tail -40 "$TMP/build.log" >&2; fail "devcontainer build failed"; }
  ok "devcontainer build succeeded (Dev Containers CLI: $(devcontainer --version))"
else
  # No Dev Containers CLI installed (installing one needs the owner's approval: AGENTS.md section 3). Emulate what it does
  # for a local feature: copy the feature into the image, export the options as upper-case variables and the remote user
  # as _REMOTE_USER, run install.sh as root during the build. This is NOT the real CLI: say so in the output.
  printf 'NOTE: the devcontainer CLI is not on PATH (it is pinned to %s in the README); emulating a feature install with docker build\n' "$CLI_VERSION"
  cat >"$TMP/ws/.devcontainer/Dockerfile.emulated" <<DOCKERFILE
FROM ubuntu:24.04
RUN apt-get update \\
    && DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends ca-certificates curl git python3 \\
    && rm -rf /var/lib/apt/lists/*
COPY test-ca.crt /usr/local/share/ca-certificates/t45-test-ca.crt
RUN update-ca-certificates
COPY gitai-teams /tmp/gitai-teams
RUN cd /tmp/gitai-teams && chmod +x install.sh \\
    && _REMOTE_USER=ubuntu BASEURL="$BASE" SETTINGSVARIANT=helper HELPERURL="$BASE/helper/gitai-otel-helper" HELPERSHA256="$HELPER_SHA" ./install.sh \\
    && rm -rf /tmp/gitai-teams
DOCKERFILE
  docker build -q -t "$IMAGE" -f "$TMP/ws/.devcontainer/Dockerfile.emulated" "$TMP/ws/.devcontainer" >"$TMP/build.log" 2>&1 ||
    { tail -40 "$TMP/build.log" >&2; fail "emulated feature build failed"; }
  ok "feature install.sh ran during a docker build (emulation, not the Dev Containers CLI)"
fi

out="$(docker run --rm --user ubuntu "$IMAGE" bash -c '
  /home/ubuntu/.git-ai/bin/git-ai --version | head -n1
  python3 -c "import json;print(json.load(open(\"/home/ubuntu/.git-ai/config.json\"))[\"custom_attributes\"][\"gitai_env\"])"
  python3 -c "import json;e=json.load(open(\"/etc/claude-code/managed-settings.json\"))[\"env\"];print(e[\"OTEL_LOG_USER_PROMPTS\"]+e[\"OTEL_LOG_ASSISTANT_RESPONSES\"]+e[\"OTEL_LOG_RAW_API_BODIES\"]+e[\"OTEL_LOG_TOOL_CONTENT\"])"
  ls /usr/local/bin/gitai-otel-helper
')"
printf '%s\n' "$out"
[[ "$(sed -n 1p <<<"$out")" == "${PIN#v}" ]] || fail "git-ai --version is not ${PIN#v}"
ok "CMP-010: git-ai --version equals the pinned tag ${PIN#v}"
[[ "$(sed -n 2p <<<"$out")" == devcontainer ]] || fail "gitai_env is not devcontainer"
ok "OPS-015: config.json has gitai_env = devcontainer"
[[ "$(sed -n 3p <<<"$out")" == 0000 ]] || fail "content flags are not all 0"
ok "PRV-014: the managed settings keep the four content flags at 0"
[[ "$(sed -n 4p <<<"$out")" == /usr/local/bin/gitai-otel-helper ]] || fail "helper not installed"
ok "OPS-014: the OTel helper is installed"

# A bad option must stop the build step with exit 2 (here: an http server URL), checked on the script itself.
rc=0
BASEURL=http://insecure.example.com SETTINGSVARIANT=pilot SHAREDTOKEN=x _REMOTE_USER=ubuntu GITAI_ROLLOUT_LOG=/dev/null \
  bash "$ROOT/deploy/rollout/devcontainer/feature/install.sh" >/dev/null 2>&1 || rc=$?
[[ "$rc" -eq 2 ]] || fail "http baseUrl exits $rc, not 2"
ok "an http baseUrl is refused with exit 2"
printf '\nALL PASSED\n'

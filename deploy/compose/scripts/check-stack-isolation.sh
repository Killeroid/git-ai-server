#!/bin/sh
# Proves two stacks do not share a project, network, volume or host port, and that both stores work at the same time
# (OPS-stack-isolation). Starts the stores of two throw-away stack ids, checks, optionally runs one integration subset in
# each at the same time (--tests), and ALWAYS removes only those two ids again. It never touches another project.
# Usage: sh deploy/compose/scripts/check-stack-isolation.sh [--tests] [idA idB]   (default ids: isoa isob)
set -eu
TESTS=0
[ "${1:-}" = "--tests" ] && { TESTS=1; shift; }
A="${1:-isoa}"
B="${2:-isob}"
cd "$(dirname "$0")/../../.."
fail=0
bad() { printf 'FAIL: %s\n' "$*"; fail=1; }
tmp="$(mktemp -d)"

cleanup() {
  rm -rf "$tmp"
  STACK_ID="$A" task stack:down >/dev/null 2>&1 || true
  STACK_ID="$B" task stack:down >/dev/null 2>&1 || true
}
trap cleanup EXIT

STACK_ID="$A" task stack:stores &
pa=$!
STACK_ID="$B" task stack:stores &
pb=$!
wait "$pa" || bad "stores of $A did not start"
wait "$pb" || bad "stores of $B did not start"

pa_name="gitai-$A"
pb_name="gitai-$B"
for p in "$pa_name" "$pb_name"; do
  [ "$(docker ps -q --filter "label=com.docker.compose.project=$p" | wc -l | tr -d ' ')" -gt 0 ] || bad "no running container in $p"
done

list() { # kind project -> sorted unique names or host ports
  case "$1" in
  network) docker network ls --filter "label=com.docker.compose.project=$2" --format '{{.Name}}' ;;
  volume) docker volume ls --filter "label=com.docker.compose.project=$2" --format '{{.Name}}' ;;
  port) docker ps --filter "label=com.docker.compose.project=$2" --format '{{.Ports}}' | tr ',' '\n' | grep -oE '(0\.0\.0\.0|127\.0\.0\.1):[0-9]+->' | sed -E 's/^[^:]*:([0-9]+)->/\1/' ;;
  esac | sort -u
}
for kind in network volume port; do
  list "$kind" "$pa_name" >"$tmp/a"
  list "$kind" "$pb_name" >"$tmp/b"
  if [ ! -s "$tmp/a" ] || [ ! -s "$tmp/b" ]; then bad "no $kind found for $pa_name or $pb_name"; continue; fi
  common="$(comm -12 "$tmp/a" "$tmp/b")"
  if [ -n "$common" ]; then
    bad "$kind shared by $pa_name and $pb_name: $common"
  else
    printf 'ok: no shared %s (%s: %s, %s: %s)\n' "$kind" "$pa_name" "$(wc -l <"$tmp/a" | tr -d ' ')" "$pb_name" "$(wc -l <"$tmp/b" | tr -d ' ')"
  fi
done
# neither stack may use a default host port
for name in "$pa_name" "$pb_name"; do
  list port "$name" >"$tmp/p"
  for p in 5432 8123 10000 443 8025 15432 8443; do
    grep -qx "$p" "$tmp/p" && bad "$name publishes the default port $p"
  done
done

if [ "$TESTS" = 1 ]; then
  STACK_ID="$A" task test:integration -- server/packages/core &
  ta=$!
  STACK_ID="$B" task test:integration -- server/packages/worker &
  tb=$!
  wait "$ta" || bad "integration (core) failed on $A"
  wait "$tb" || bad "integration (worker) failed on $B"
fi

if [ "$fail" = 0 ]; then echo "stack isolation: OK"; else echo "stack isolation: FAILED"; exit 1; fi

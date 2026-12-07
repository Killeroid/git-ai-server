#!/bin/sh
# Stack identity helper for the Taskfile (OPS-stack-isolation). Single source of the project name and the host ports.
#
#   STACK_ID unset or empty: project `gitai`, default host ports (today's behaviour).
#   STACK_ID=<token>       : project `gitai-<token>`, every host port shifted by one offset (see below).
#
# Offset: 1000 + (cksum(STACK_ID) mod 800) * 10, or STACK_PORT_OFFSET when set (a number from 1 to 40000).
# Usage: stack.sh <compose|exports|id|guard|ls|down-guard> [port names for guard]
set -eu

BASE_PG=5432 BASE_CH=8123 BASE_BLOB=10000 BASE_HTTPS=443 BASE_MAILPIT=8025 BASE_CUBE=15432 BASE_WAF=8443
NAMES="PG CH BLOB HTTPS MAILPIT CUBE WAF"
ID="${STACK_ID:-}"

die() {
  printf 'stack: %s\n' "$*" >&2
  exit 1
}

if [ -n "$ID" ]; then
  printf '%s' "$ID" | grep -Eq '^[a-z0-9][a-z0-9-]{0,15}$' ||
    die "STACK_ID '$ID' is invalid: use 1 to 16 characters from a-z, 0-9 and '-', starting with a letter or digit (for example t23)"
  PROJECT="gitai-$ID"
  if [ -n "${STACK_PORT_OFFSET:-}" ]; then
    printf '%s' "$STACK_PORT_OFFSET" | grep -Eq '^[0-9]{1,5}$' || die "STACK_PORT_OFFSET must be a whole number"
    OFFSET="$STACK_PORT_OFFSET"
  else
    SUM="$(printf '%s' "$ID" | cksum | cut -d' ' -f1)"
    OFFSET=$((1000 + (SUM % 800) * 10))
  fi
  [ "$OFFSET" -ge 1 ] && [ $((BASE_CUBE + OFFSET)) -le 65535 ] || die "port offset $OFFSET puts a port outside 1-65535"
else
  PROJECT=gitai
  OFFSET=0
fi

port() { eval "echo \$((BASE_$1 + OFFSET))"; }

port_vars() { # KEY=VALUE pairs (GITAI_PORT_PG=5432 ...), the names compose.yaml interpolates
  for n in $NAMES; do printf 'GITAI_PORT_%s=%s ' "$n" "$(port "$n")"; done
}

running_projects() { # one gitai project name per line
  docker ps --format '{{.Label "com.docker.compose.project"}}' | grep -E '^gitai(-[a-z0-9-]+)?$' | sort -u || true
}

case "${1:-}" in
compose) # the COMPOSE prefix of the Taskfile
  if [ -z "$ID" ]; then
    echo "docker compose -f deploy/compose/compose.yaml"
  else
    echo "env $(port_vars)docker compose -p $PROJECT -f deploy/compose/compose.yaml"
  fi
  ;;
exports) # shell snippet for LOCAL_ENV
  for n in $NAMES; do printf 'export GITAI_PORT_%s=%s\n' "$n" "$(port "$n")"; done
  ;;
id)
  printf 'STACK_ID=%s project=%s port_offset=%s\n' "${ID:-<unset>}" "$PROJECT" "$OFFSET"
  printf 'postgres=%s clickhouse=%s azurite=%s https=%s mailpit=%s cube_sql=%s waf=%s\n' \
    "$(port PG)" "$(port CH)" "$(port BLOB)" "$(port HTTPS)" "$(port MAILPIT)" "$(port CUBE)" "$(port WAF)"
  ;;
guard) # guard <PG|CH|...>...: fail on a busy host port, warn when more than 3 other stacks run
  shift
  published="$(docker ps --filter "label=com.docker.compose.project=$PROJECT" --format '{{.Ports}}' || true)"
  for n in "$@"; do
    p="$(port "$n")"
    case "$published" in *":$p->"*) continue ;; esac # ours already (a re-run of `up`)
    if nc -z 127.0.0.1 "$p" >/dev/null 2>&1 || nc -z ::1 "$p" >/dev/null 2>&1; then
      die "host port $p ($n) is already in use and not by project $PROJECT (STACK_ID=${ID:-<unset>}). Pick another STACK_ID, or set STACK_PORT_OFFSET, then run again. 'task stack:ls' shows who holds the gitai ports."
    fi
  done
  others="$(running_projects | grep -vx "$PROJECT" | wc -l | tr -d ' ')"
  if [ "$others" -ge 3 ]; then
    printf 'stack: WARNING %s other gitai stacks are already running; a test stack needs about 1.5 GB, so more than 3 at once can exhaust Docker memory (docs/dev-environment.md). Not blocking.\n' "$others" >&2
  fi
  ;;
ls)
  docker ps --format '{{.Label "com.docker.compose.project"}}|{{.Names}}|{{.Ports}}' |
    awk -F'|' '$1 ~ /^gitai(-[a-z0-9-]+)?$/ {
      n[$1]++
      c = split($3, a, ", ")
      for (i = 1; i <= c; i++) if (match(a[i], /^(0\.0\.0\.0|127\.0\.0\.1):[0-9]+/)) {
        v = a[i]; sub(/^[^:]*:/, "", v); sub(/->.*/, "", v); h[$1] = h[$1] " " v
      }
    }
    END {
      printf "%-22s %-11s %s\n", "PROJECT", "CONTAINERS", "HOST PORTS"
      for (k in n) {
        m = split(h[k], b, " "); delete seen; s = ""
        for (i = 1; i <= m; i++) if (!(b[i] in seen)) { seen[b[i]] = 1; s = s " " b[i] }
        printf "%-22s %-11s%s\n", k, n[k], s
      }
    }'
  ;;
down-guard) # refuse to remove the default stack from an agent worktree
  if [ -z "$ID" ] && [ "$(git rev-parse --git-dir)" != "$(git rev-parse --git-common-dir)" ] && [ "${STACK_DOWN_DEFAULT:-0}" != 1 ]; then
    die "refusing: this is a linked worktree and STACK_ID is not set, so 'down -v' would remove the DEFAULT shared stack (project gitai) that other agents may use. Run 'export STACK_ID=<your task id>' first. To really remove the default stack, hold the old docker.lock and set STACK_DOWN_DEFAULT=1."
  fi
  [ -n "$ID" ] || printf 'stack: WARNING removing the DEFAULT stack (project gitai) and its volumes.\n' >&2
  ;;
*)
  die "usage: stack.sh compose|exports|id|guard|ls|down-guard"
  ;;
esac

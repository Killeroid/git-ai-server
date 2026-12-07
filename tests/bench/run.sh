#!/usr/bin/env bash
# T32: builds the compiled benchmark and runs it with the environment of deploy/compose/.env (BENCH_ENV_FILE
# overrides the file). The compose host names become localhost and the ports follow STACK_ID, exactly as the
# Taskfile does for the integration tests. A real run never uses tsx: the script is dist/bin/gitai-bench.js.
#
# Usage (from the repo root; arguments go to the script, see tests/bench/README.md):
#   GITHUB_BENCH_TOKEN=... tests/bench/run.sh --repo-url https://github.com/<org>/<repo>.git \
#     --repo-id "$(uuidgen)" --mirror-root /var/lib/gitai/bench-mirrors --bench-org-id "$(uuidgen)" \
#     --out tests/bench/results/$(date +%F)-<repo>.md
# stdout carries only the report path.
set -euo pipefail

cd "$(dirname "$0")/../.."
ENV_FILE="${BENCH_ENV_FILE:-deploy/compose/.env}"
[ -f "$ENV_FILE" ] || { echo "run.sh: $ENV_FILE not found (copy deploy/compose/.env.example)" >&2; exit 2; }

pnpm --filter @gitai/worker build >&2

set -a
# shellcheck disable=SC1090
. "$ENV_FILE"
set +a

# Debug logging of every git call would skew the timings and fill stdout: quiet unless asked for.
export LOG_LEVEL="${BENCH_LOG_LEVEL:-warn}"

if [ "${BENCH_KEEP_HOSTS:-0}" != 1 ]; then
  local_host() { printf '%s' "$1" | sed -E 's#(://([^/@]*@)?)[A-Za-z0-9._-]+([:/])#\1localhost\3#g'; }
  DATABASE_URL="$(local_host "$DATABASE_URL")"
  CLICKHOUSE_URL="$(local_host "$CLICKHOUSE_URL")"
  BLOB_CONNECTION_STRING="$(local_host "$BLOB_CONNECTION_STRING")"
  eval "$(sh deploy/compose/scripts/stack.sh exports)"
  port_shift() { printf '%s' "$1" | sed -e "s#localhost:5432#localhost:$GITAI_PORT_PG#g" -e "s#localhost:8123#localhost:$GITAI_PORT_CH#g" -e "s#localhost:10000#localhost:$GITAI_PORT_BLOB#g"; }
  DATABASE_URL="$(port_shift "$DATABASE_URL")"
  CLICKHOUSE_URL="$(port_shift "$CLICKHOUSE_URL")"
  BLOB_CONNECTION_STRING="$(port_shift "$BLOB_CONNECTION_STRING")"
  export DATABASE_URL CLICKHOUSE_URL BLOB_CONNECTION_STRING
fi

exec node server/packages/worker/dist/bin/gitai-bench.js "$@"

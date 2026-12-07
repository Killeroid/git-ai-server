#!/usr/bin/env bash
# task kind:down: delete the cluster and the registry, stop the compose services kind:up started (T49).
# Removes only the kind cluster `gitai`, the container `kind-registry` and this STACK_ID's compose services and their
# volumes; never prunes anything else.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
cd "$root"

command -v kind >/dev/null 2>&1 || {
  echo "kind:down: kind is not installed; there is no cluster to delete" >&2
  exit 1
}

kind delete cluster --name gitai
if [ -n "$(docker ps -aq --filter name='^kind-registry$')" ]; then
  docker rm -f kind-registry >/dev/null
fi

docker rm -f "kind-fwd-gitai${STACK_ID:+-$STACK_ID}" "kind-entra-tls-gitai${STACK_ID:+-$STACK_ID}" >/dev/null 2>&1 || true
sh deploy/compose/scripts/stack.sh down-guard
compose="$(sh deploy/compose/scripts/stack.sh compose)"
# shellcheck disable=SC2086
$compose --env-file deploy/compose/.env.test --profile stores --profile app --profile test \
  rm -sfv postgres azurite blob-init mailpit egress-proxy mock-github mock-entra

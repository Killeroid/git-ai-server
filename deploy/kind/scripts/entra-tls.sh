#!/usr/bin/env bash
# A TLS front for the compose mock-entra, so the kind pods can use an https issuer (T49-q1, T42F1 item 2).
# The chart always runs APP_ENV=prod, where the OIDC client refuses an http issuer (core/src/directory/oidc.ts:173), and
# mock-entra (tests/mock-entra, compose; both untouched) serves http only. This runs Caddy in mock-entra's network namespace:
#   mock-entra:8443 (https, certificate for the name `mock-entra` signed by the compose CA) -> 127.0.0.1:8080
# Sharing the namespace makes the connection come from 127.0.0.1, which uvicorn trusts for X-Forwarded-Proto, so the
# discovery document and the ID tokens carry the issuer https://mock-entra:8443/<tenant>/v2.0 (the Host header is kept).
# Usage: entra-tls.sh <compose project name>      Idempotent: the container is recreated, the certificate is kept.
# Needs `task certs`. The container is removed by down.sh (and is lost when mock-entra is recreated, so up.sh runs this last).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
# shellcheck disable=SC1091
. "$here/../versions.env"

project="${1:?compose project name, for example gitai or gitai-kind}"
dir="$root/deploy/compose/certs/kind-mock-entra"
name="kind-entra-tls-$project"
mkdir -p "$dir"

[ -f "$dir/tls.crt" ] && [ -f "$dir/tls.key" ] || bash "$here/secrets.sh" leaf mock-entra "$dir/tls.crt" "$dir/tls.key"
cat >"$dir/Caddyfile" <<'CADDY'
{
	auto_https off
	admin off
}
https://mock-entra:8443 {
	tls /etc/caddy/tls/tls.crt /etc/caddy/tls/tls.key
	reverse_proxy 127.0.0.1:8080
}
CADDY

cid="$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=mock-entra")"
[ -n "$cid" ] || {
  echo "entra-tls.sh: compose service mock-entra of project $project is not running" >&2
  exit 1
}
docker rm -f "$name" >/dev/null 2>&1 || true
docker run -d --restart=unless-stopped --name "$name" --network "container:$cid" -v "$dir:/etc/caddy/tls:ro" \
  "$TLS_FRONT_IMAGE" caddy run --config /etc/caddy/tls/Caddyfile --adapter caddyfile >/dev/null

for _ in $(seq 1 30); do
  if docker exec "$name" wget --no-check-certificate -qO- https://mock-entra:8443/_mock/health >/dev/null 2>&1; then
    exit 0
  fi
  sleep 1
done
echo "entra-tls.sh: the TLS front did not answer on 8443: docker logs $name" >&2
exit 1

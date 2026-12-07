#!/usr/bin/env bash
# Validates config.yaml with each auth overlay using the pinned collector image (needs only Docker; no stack, no network at run time).
set -euo pipefail
dir="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
image="otel/opentelemetry-collector-contrib:0.120.0"
for mode in proxy oidc shared; do
  docker run --rm -v "$dir:/c:ro" \
    -e CLICKHOUSE_TCP_ENDPOINT=tcp://clickhouse:9000 -e CLICKHOUSE_USER=gitai -e CLICKHOUSE_PASSWORD=gitai \
    -e OTEL_PROXY_TOKEN=validate-proxy-token -e OTEL_SHARED_TOKEN=validate-shared-token \
    -e ORG_ID=01920000-0000-7000-8000-000000000001 -e PUBLIC_BASE_URL=https://gitai.localtest.me \
    "$image" validate --config=/c/config.yaml --config="/c/auth-$mode.yaml"
  echo "ok: $mode"
done

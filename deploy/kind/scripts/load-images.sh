#!/usr/bin/env bash
# Builds the gitai images and mirrors the third-party images into the local registry at localhost:5001 (T49).
# Usage: load-images.sh <tag>      (up.sh passes kind-<git sha>; never latest)
# The chart pulls <image.registry>/<name>:<image.tag> for gitai-server, gitai-web, gitai-cube and gitai-otel, and
# <registry>/clickhouse/clickhouse-server:25.8 and <registry>/altinity/{clickhouse-operator,metrics-exporter}:0.24.5.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
cd "$root"
# shellcheck disable=SC1091
. "$here/../versions.env"

tag="${1:?image tag, for example kind-0123456789ab}"
[ "$tag" != latest ] || {
  echo "load-images.sh: the tag must not be latest" >&2
  exit 1
}
registry=localhost:5001

# api and worker are one image: the `api` target of server/Dockerfile (T42 hand-off, 09 section 1)
docker build -f server/Dockerfile --target api -t "$registry/gitai-server:$tag" .
docker build -f web/Dockerfile --build-arg NEXT_PUBLIC_DEV_AUTH=0 -t "$registry/gitai-web:$tag" web

# gitai-otel and gitai-cube are built from deploy/images (T42F1), with the pins of versions.env as the base images
docker build -f deploy/images/otel/Dockerfile --build-arg "BASE=$OTEL_COLLECTOR_IMAGE" -t "$registry/gitai-otel:$tag" deploy/otel-collector
docker build -f deploy/images/cube/Dockerfile --build-arg "BASE=$CUBE_IMAGE" -t "$registry/gitai-cube:$tag" deploy/cube

# pulled once, kept under the same repository path the chart's values use (registry + repository)
for image in "$CLICKHOUSE_IMAGE" "$CLICKHOUSE_OPERATOR_IMAGE" "$CLICKHOUSE_METRICS_IMAGE"; do
  docker pull "$image"
  docker tag "$image" "$registry/$image"
done

for image in "gitai-server:$tag" "gitai-web:$tag" "gitai-otel:$tag" "gitai-cube:$tag" \
  "$CLICKHOUSE_IMAGE" "$CLICKHOUSE_OPERATOR_IMAGE" "$CLICKHOUSE_METRICS_IMAGE"; do
  docker push "$registry/$image"
done

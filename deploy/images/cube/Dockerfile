# gitai-cube: upstream Cube, pinned, with the T35 model, as the chart's `cube` Deployment pulls it (<registry>/gitai-cube:<tag>).
# Build context: deploy/cube (cube.js and model/; its .dockerignore leaves out test/):
#   docker build -f deploy/images/cube/Dockerfile -t <registry>/gitai-cube:<tag> deploy/cube
# CUBEJS_SCHEMA_PATH=model, which the chart already sets, finds the cubes under /cube/conf/model.
# The pin equals compose's image (deploy/versions.md). The chart sets CUBEJS_CACHE_AND_QUEUE_DRIVER (cube.cacheAndQueueDriver).
# Digest pinning: BASE is a tag. Before production, resolve it to a digest (BASE=cubejs/cube:v1.3.0@sha256:<digest>, from the ACR
# import) so a retagged upstream image cannot change the build.
ARG BASE=cubejs/cube:v1.3.0
FROM ${BASE}
COPY . /cube/conf/
# the image runs as root by default; uid 1000 is the `node` user it ships (the chart's securityContext does not set runAsUser)
USER 1000:1000

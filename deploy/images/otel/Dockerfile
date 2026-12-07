# gitai-otel: the OpenTelemetry Collector (contrib) with the gitai pipeline configuration baked in (T18's files in deploy/otel-collector).
# The chart pulls <registry>/gitai-otel:<tag> and starts it with --config=/etc/otelcol/config.yaml --config=/etc/otelcol/auth-<mode>.yaml.
# Build context: deploy/otel-collector (T18's directory, which stays where it is; a small context, not the whole repository):
#   docker build -f deploy/images/otel/Dockerfile -t <registry>/gitai-otel:<tag> deploy/otel-collector
# The base image is pinned and equals compose's image (deploy/versions.md); the contrib image is scratch-based, so there is no RUN step.
ARG BASE=otel/opentelemetry-collector-contrib:0.120.0
FROM ${BASE}
COPY config.yaml auth-proxy.yaml auth-oidc.yaml auth-shared.yaml allowlist.json /etc/otelcol/

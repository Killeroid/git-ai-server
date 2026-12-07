# syntax=docker/dockerfile:1.7
# The e2e runner (owned by T09; docs/tasks/T09-e2e-harness.md step 1). Build context is the repo root.
# The Rust stage only builds the pinned upstream git-ai CLI; keep it identical to the gitai-bin stage of server/Dockerfile
# (same GITAI_REV, OSS_BUILD=1, release mode) so the tests and the worker run byte-identical CLI builds.
FROM rust:1.90-bookworm AS gitai-bin
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*
ARG GITAI_REV=cb36be43183841dfb378921eeb167469732667ce
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    OSS_BUILD=1 cargo install --locked --git https://github.com/git-ai-project/git-ai --rev $GITAI_REV --root /opt/git-ai git-ai

FROM python:3.12-slim-bookworm
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl procps \
    && rm -rf /var/lib/apt/lists/*
# uv is pinned to 0.13.5 (09 section 10 G45), in step with the setup-uv input in CI.
COPY --from=ghcr.io/astral-sh/uv:0.13.5 /uv /uvx /usr/local/bin/
# The binary must keep the file name `git-ai`: under any other name it acts as a git shim.
COPY --from=gitai-bin /opt/git-ai/bin/git-ai /usr/local/bin/git-ai
ENV UV_PROJECT_ENVIRONMENT=/opt/venv UV_PYTHON=3.12 UV_FROZEN=1 UV_LINK_MODE=copy UV_PYTHON_DOWNLOADS=never
COPY pyproject.toml uv.lock /opt/proj/
RUN cd /opt/proj && uv sync --group e2e --no-install-project
COPY tests/e2e/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN chmod +x /usr/local/bin/entrypoint.sh
ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
# `task stack:test` starts every service of the test profile with `up --wait`, which fails for a container that exits.
# The runner idles; tests run in a separate container (`docker compose run --rm e2e-runner <command>` replaces this CMD).
CMD ["sleep", "infinity"]
WORKDIR /work

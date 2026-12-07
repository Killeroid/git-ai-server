# syntax=docker/dockerfile:1.7
# The server image (owned by T02; 09 section 1 "Container images", section 10.8 TS9, TS12, TS13).
# Build context is the repo root; compose sets context ../.. and this dockerfile. The targets `api` and `worker` are the
# same image content with a different CMD:
#   docker build -f server/Dockerfile --target api .
ARG NODE_VERSION=22.23.5

# The pinned git-ai CLI, built exactly like upstream's release workflow (release mode, OSS_BUILD=1).
FROM rust:1.90-bookworm AS gitai-bin
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*
ARG GITAI_REV=cb36be43183841dfb378921eeb167469732667ce
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    OSS_BUILD=1 cargo install --locked --git https://github.com/git-ai-project/git-ai --rev $GITAI_REV --root /opt/git-ai git-ai

# Workspace build: the napi-rs addon (Rust 1.90.0, built natively for this platform, glibc) and the compiled dist/ of
# every TypeScript package.
FROM node:${NODE_VERSION}-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev \
    && rm -rf /var/lib/apt/lists/*
ENV RUSTUP_HOME=/usr/local/rustup CARGO_HOME=/usr/local/cargo PATH=/usr/local/cargo/bin:$PATH \
    RUSTUP_TOOLCHAIN=1.90.0 COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN curl -fsSL https://sh.rustup.rs | sh -s -- -y --default-toolchain 1.90.0 --profile minimal
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml .nvmrc rust-toolchain.toml tsconfig.base.json tsconfig.build.json ./
COPY server/packages/api/package.json server/packages/api/package.json
COPY server/packages/compat/package.json server/packages/compat/package.json
COPY server/packages/core/package.json server/packages/core/package.json
COPY server/packages/gitops/package.json server/packages/gitops/package.json
COPY server/packages/native/package.json server/packages/native/package.json
COPY server/packages/worker/package.json server/packages/worker/package.json
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile
COPY server/packages/ server/packages/
RUN --mount=type=cache,target=/usr/local/cargo/registry \
    --mount=type=cache,target=/usr/local/cargo/git \
    --mount=type=cache,target=/app/server/packages/native/target \
    pnpm --filter @gitai/native build:release
RUN pnpm exec tsc -b tsconfig.build.json

# Production dependencies only: no devDependencies, no @napi-rs/cli, no TypeScript.
FROM node:${NODE_VERSION}-bookworm-slim AS prod-deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
WORKDIR /app
COPY package.json pnpm-workspace.yaml pnpm-lock.yaml ./
COPY server/packages/api/package.json server/packages/api/package.json
COPY server/packages/compat/package.json server/packages/compat/package.json
COPY server/packages/core/package.json server/packages/core/package.json
COPY server/packages/gitops/package.json server/packages/gitops/package.json
COPY server/packages/native/package.json server/packages/native/package.json
COPY server/packages/worker/package.json server/packages/worker/package.json
RUN --mount=type=cache,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prod --ignore-scripts

FROM node:${NODE_VERSION}-bookworm-slim AS runtime
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl git tini \
    && rm -rf /var/lib/apt/lists/* \
    && git config --system safe.directory '*'
COPY --from=gitai-bin /opt/git-ai/bin/git-ai /usr/local/bin/git-ai
ENV GITAI_BIN=/usr/local/bin/git-ai NODE_ENV=production NODE_USE_ENV_PROXY=1 \
    NODE_OPTIONS=--disable-warning=UNDICI-EHPA
WORKDIR /app
COPY --from=prod-deps /app/node_modules ./node_modules
# package.json files and any per-package node_modules (pnpm links workspace packages there); a package without dependencies has none.
COPY --from=prod-deps /app/server/packages server/packages
COPY --from=build /app/server/packages/api/dist server/packages/api/dist
COPY --from=build /app/server/packages/compat/dist server/packages/compat/dist
COPY --from=build /app/server/packages/core/dist server/packages/core/dist
COPY --from=build /app/server/packages/gitops/dist server/packages/gitops/dist
COPY --from=build /app/server/packages/worker/dist server/packages/worker/dist
COPY --from=build /app/server/packages/native/index.js /app/server/packages/native/index.d.ts /app/server/packages/native/package.json /app/server/packages/native/*.node server/packages/native/
COPY server/migrations/ server/migrations/
# The files keep the build context's permissions (owner-only on some developer machines): the non-root user must read them.
RUN chmod -R a+rX server/migrations
# deploy/client-config/ (T20) may not exist yet: copy it only when present (09 section 10 F3, TS12 item 2).
RUN --mount=type=bind,source=deploy,target=/ctx \
    if [ -d /ctx/client-config ]; then mkdir -p deploy && cp -r /ctx/client-config deploy/client-config; fi
# The worker's otel_source_discovery seeds the claude-code source from this file (OTEL_ALLOWLIST_PATH, T18).
COPY deploy/otel-collector/allowlist.json deploy/otel-collector/allowlist.json
RUN chmod a+r deploy/otel-collector/allowlist.json
COPY deploy/compose/scripts/entrypoint.sh /usr/local/bin/entrypoint.sh
RUN groupadd --gid 10001 gitai && useradd --uid 10001 --gid 10001 --no-create-home --shell /usr/sbin/nologin gitai \
    && mkdir -p /var/lib/gitai/mirrors /var/lib/gitai/sandboxes \
    && chown 10001:10001 /var/lib/gitai/mirrors /var/lib/gitai/sandboxes
USER 10001
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/entrypoint.sh"]

FROM runtime AS api
EXPOSE 8080
CMD ["node", "server/packages/api/dist/main.js", "serve"]

FROM runtime AS worker
CMD ["node", "server/packages/worker/dist/main.js"]


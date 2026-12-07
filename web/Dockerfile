# The web app image (T13): Next.js standalone output on node 22, non-root, port 3000.
# Build context is web/ (deploy/compose/compose.yaml). NEXT_PUBLIC_DEV_AUTH is a build-time variable: `1` shows the
# dev login form (dev and test compose only); the default `0` is the production setting. A deploy build passes
# PROD_BUILD=1, and the build then fails if NEXT_PUBLIC_DEV_AUTH is 1 (src/lib/build-guard.ts).
# The Node patch is the one of server/Dockerfile (deploy/versions.md, equal to .nvmrc).
ARG NODE_VERSION=22.23.5

FROM node:${NODE_VERSION}-bookworm-slim AS deps
WORKDIR /app
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
RUN pnpm install --frozen-lockfile

FROM node:${NODE_VERSION}-bookworm-slim AS build
WORKDIR /app
RUN corepack enable
ARG NEXT_PUBLIC_DEV_AUTH=0
ARG PROD_BUILD=0
ENV NEXT_PUBLIC_DEV_AUTH=$NEXT_PUBLIC_DEV_AUTH \
    PROD_BUILD=$PROD_BUILD \
    NEXT_TELEMETRY_DISABLED=1
COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN pnpm build

FROM node:${NODE_VERSION}-bookworm-slim AS run
WORKDIR /app
ENV NODE_ENV=production \
    NEXT_TELEMETRY_DISABLED=1 \
    PORT=3000 \
    HOSTNAME=0.0.0.0
RUN groupadd --system --gid 10001 app && useradd --system --uid 10001 --gid app --no-create-home app
COPY --from=build --chown=app:app /app/.next/standalone ./
COPY --from=build --chown=app:app /app/.next/static ./.next/static
USER app
EXPOSE 3000
HEALTHCHECK --interval=5s --timeout=5s --retries=30 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:3000/login').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"]
CMD ["node", "server.js"]

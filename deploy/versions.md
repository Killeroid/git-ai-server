# Versions in use

Every image and tool the dev and test stack uses (09 section 1 and section 10 G38). Never `latest`.
Checked on 2026-12-02 (macOS arm64, OrbStack) with Docker Engine 29.8.2 and **Docker Compose v5.5.0** (`docker compose version`).

| Thing | Version used | Where | Note |
|---|---|---|---|
| Node.js | 22.23.5 (`node:22.23.5-bookworm` build stage, `node:22.23.5-bookworm-slim` prod-deps and runtime), equal to `.nvmrc` | `server/Dockerfile` (`ARG NODE_VERSION`) | 09 section 10.8 TS12: this patch supports `NODE_USE_ENV_PROXY` |
| pnpm | 9.15.9 (`packageManager`, activated with `corepack enable`) | `server/Dockerfile` | |
| Rust | 1.90.0 (`rust:1.90-bookworm` for the git-ai stage, rustup 1.90.0 minimal in the build stage) | `server/Dockerfile` | Native addon and git-ai build stages only; not in the runtime image |
| git-ai (upstream) | release `v1.7.7`, commit `cb36be43183841dfb378921eeb167469732667ce`, `git-ai --version` prints `1.7.7`, release mode, `OSS_BUILD=1` | `server/Dockerfile` stage `gitai-bin` | |
| Debian (runtime image) | bookworm, from `node:22.23.5-bookworm-slim` (glibc; no musl) | `server/Dockerfile` | |
| PostgreSQL | `postgres:16` | `compose.yaml` | |
| ClickHouse | `clickhouse/clickhouse-server:25.8` | `compose.yaml` | |
| Azurite | `mcr.microsoft.com/azure-storage/azurite:3.34.0` | `compose.yaml` | |
| Azure CLI (blob-init) | `mcr.microsoft.com/azure-cli:2.67.0` | `compose.yaml` | |
| Caddy | `caddy:2.8` | `compose.yaml` | |
| Mailpit | `axllent/mailpit:v1.21.8` | `compose.yaml` | |
| Squid | `ubuntu/squid:6.6-24.04_beta` | `compose.yaml` | |
| OTel Collector contrib | `otel/opentelemetry-collector-contrib:0.120.0` | `compose.yaml` | |
| Cube | `cubejs/cube:v1.3.0` | `compose.yaml` | |
| ModSecurity CRS (WAF profile) | `owasp/modsecurity-crs:4.8.0-nginx-202411071011` | `compose.yaml` | **Substitution.** `4.8.0-nginx` does not exist on Docker Hub; the 4.8.0 line is published only as dated tags (`202410301110`, `202411071011`). Used the latest dated tag of the same 4.8.0 line (09 section 1 rule). |
| socat (host-ports forwarder) | `alpine/socat:1.8.0.1` | `compose.yaml` | 09 section 10 G44 |
| mkcert | optional, any recent version | `scripts/make-certs.sh` | falls back to openssl |
| clickhouse-backup (T43 CronJobs) | `altinity/clickhouse-backup:2.6.3` | `deploy/helm/gitai/templates/backup/` (`backup.image.tag`) | Tag confirmed to exist on Docker Hub (tags API, 2026-12-04); never pulled or run here. Import into the ACR with `az acr import`. |
| kubectl image (T43 snapshot CronJob) | `alpine/k8s:1.31.4` | `deploy/helm/gitai/templates/backup/clickhouse-snapshot-cronjob.yaml` (`backup.kubectl.tag`) | Tag confirmed to exist on Docker Hub (2026-12-04); never pulled or run here. T43's hand-off named `bitnami/kubectl:1.31.4`; the chart uses `alpine/k8s` (a shell with kubectl). |
| Azure CLI (backup marker) | `azure-cli:2.67.0` (the compose pin, `mcr.microsoft.com/azure-cli:2.67.0`) | backup CronJob container `marker` (`backup.azureCli.tag`) | Same tag as compose's `blob-init`; import into the ACR under `azure-cli:2.67.0`. |
| gitai-otel (chart image) | built from `deploy/images/otel/Dockerfile`, base `otel/opentelemetry-collector-contrib:0.120.0` | `deploy/images/otel`, `deploy/kind/scripts/load-images.sh` | Tag chosen by CI (`image.tag`), never `latest`. The base equals compose's pin. |
| gitai-cube (chart image) | built from `deploy/images/cube/Dockerfile`, base `cubejs/cube:v1.3.0` | `deploy/images/cube`, `deploy/kind/scripts/load-images.sh` | Tag chosen by CI, never `latest`. Upstream image until T35 adds `deploy/cube`. |
| Caddy (kind TLS front for mock-entra) | `caddy:2.8` | `deploy/kind/versions.env` (`TLS_FRONT_IMAGE`) | Same tag as compose. |

Substitution rule (09 section 1): if a pinned tag turns out to be missing in the registry, use the nearest newer patch of the same minor line and record it here. Not verifiable from this machine: that the ACR import of the three third-party images above succeeds (I6).

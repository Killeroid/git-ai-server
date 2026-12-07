# T02 — Dev stack: Docker Compose, TLS, Azurite, service images

> Incorporates 09 §10 amendments: A6, E2, F2, F3, G7, G18, G21, G23, G24, G27, G33, G34, G35, G36, G38, G39, G43, G44, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M0 |
| Wave | 1 |
| Size | M |
| Depends on | T01 |
| Blocks | T09, T18, T42 |
| Implements | OPS-020 (partly: the network and proxy), OPS-022 (partly: the profile), OPS-001 (partly: the compose stack and its health; service contents are their owners'), OPS-002 (partly: image pins and `deploy/versions.md`), NFR-012 (partly: HTTPS in dev and test), PLT-014 (partly: AC2, `.env.example` and `.env.test` hold every variable with fake values), PLT-021 (partly: AC1, the four Blob containers exist in dev and test), OTL-001 (partly: the Caddy route), CMP-007 (partly: the api and worker image with the pinned git-ai binary and the native addon) |
| Branch | `task/T02-dev-stack` |

**Goal:** One command (`task stack:up`) brings up the whole local stack behind HTTPS at `https://gitai.localtest.me`; the same compose file runs the test stack (`task stack:test`).

**Done when:** every box in "Definition of done" is ticked; in short: `docker compose ... config -q` exits 0, `task stack:stores` brings Postgres, ClickHouse and Azurite up healthy with the four Blob containers, and the api and worker image prints `git-ai` version `1.7.7`, runs Node 22 as a non-root user and loads the native addon.

## Goal
One command (`task stack:up`) brings up the whole local stack behind HTTPS at `https://gitai.localtest.me`: Postgres, ClickHouse, Azurite (Azure Blob emulator) with its containers created, a TLS proxy, and the api, worker, web, OTel Collector and Cube services (the last three only once their owners' files exist). The same compose file runs the test stack (`task stack:test`) with fake secrets, a mock GitHub and an e2e test runner. The git-ai CLI refuses non-HTTPS OAuth (05 §0 F1), so TLS is mandatory even in dev.

## Read first
- `SPECS.md` §23 (OPS-001, OPS-002), §22 (NFR-012), §24 (PLT-014, PLT-021 and the environment-variable table in 24.3).
- `docs/09-build-contracts.md` §1 (image versions and "Container images"), §2 (ownership), §3.6 (blob containers), §7 (environment variables), §8 (testing), §10 A6, E2, F2, F3, TS8, TS9.
- `docs/03-architecture.md` §1 "Routing" table and §5 last line (dev stack).
- `docs/tasks/T01-repo-scaffold.md` "Interfaces you provide" items 10 and 11 (Taskfile targets and profiles you must match; the `@gitai/native` skeleton the image builds).
- `reference-rust-build/Dockerfile.rust` (the Rust-era image: the `gitai-bin` stage carries over) and `reference-rust-build/handoffs/T02.md`, `T02F1.md` (what the Rust build learned about compose, Squid, WAF and healthchecks).

## Context
- **This task adopts a seeded compose stack.** The Rust-era build of T02 is merged and its language-neutral output is already in the repo. Seeded and kept as they are: `deploy/compose/compose.yaml`, `.env.example`, `.env.test`, `Caddyfile`, `README.md`, `scripts/make-certs.sh`, `scripts/entrypoint.sh`, `egress/` (`squid.conf`, `allowlist.dev.txt`, `allowlist.test.txt`), `waf/`, and `deploy/versions.md`. **Not seeded, you write:** `server/Dockerfile` and `server/Dockerfile.dockerignore`. Your work is: (1) check that the seeded files still match everything below (run the "Tests to write" checks first); (2) write the Node multi-stage `server/Dockerfile` (item 8, 09 §1 "Container images"); (3) make the edits in the table "Seeded lines that mention Rust and must change" below; (4) update `deploy/versions.md` and the README. Do not rewrite the compose topology, the Caddyfile, the egress or WAF files, or the env tables: they are language-neutral and tested.
- **Seeded lines that mention Rust, `cargo` or the old binaries and must change** (found with `grep -niE 'rust|cargo|gitai-api|gitai-worker|crates|include_bytes|\.rs\b'`):

  | File and line | Now says | Must become |
  |---|---|---|
  | `deploy/compose/compose.yaml` `migrate` service `command:` (about line 127) | `["gitai-api", "migrate"]` | `["node", "server/packages/api/dist/main.js", "migrate"]` |
  | `deploy/compose/compose.yaml` `api` service `command:` (about line 141) | `["gitai-api", "serve"]` | `["node", "server/packages/api/dist/main.js", "serve"]` |
  | `deploy/compose/compose.yaml` `worker` service `command:` (about line 156) | `["gitai-worker"]` | `["node", "server/packages/worker/dist/main.js"]` (the entry file is T05's; see "TypeScript notes and open questions" item 2) |
  | `deploy/compose/compose.yaml` `x-app-build` and the `target: api` / `target: worker` lines | build context `../..`, `server/Dockerfile` | unchanged: the new Dockerfile keeps the stage names `api` and `worker` |
  | `deploy/compose/.env.example` and `.env.test`, comments at lines 28 and 37 | "created by `gitai-api migrate`" | "created by the api's `migrate` subcommand (`node server/packages/api/dist/main.js migrate`)" (comment text only; no variable changes) |
  | `deploy/compose/README.md` line 20 | "until `gitai-api serve` exists (T08)" | "until the api's `serve` subcommand exists (T08)" |
  | `deploy/compose/README.md` line 44 (images check) | builds `migrate api worker`, prints `1.7.7` | same command; add the checks for Node 22, non-root user and the native addon (see "Tests to write") |
  | `deploy/compose/scripts/entrypoint.sh` | runs `update-ca-certificates` (needs root) | non-root version, item 6 |
  | `deploy/versions.md` | Rust 1.90.0 row for the image; Debian row | add Node and pnpm rows; mark Rust as "native addon and git-ai build stages only"; record the Node image patch |
  | `deploy/compose/compose.yaml` env of app services | `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` only | add `NODE_USE_ENV_PROXY: "1"` to `x-proxy-env` (Node's built-in `fetch` ignores the proxy variables otherwise; see "TypeScript notes and open questions" item 3) |
  | `deploy/compose/compose.yaml` `worker` volumes | `mirrors`, `remotes` | unchanged, but the image creates `/var/lib/gitai/mirrors` owned by the runtime user so the named volume inherits that owner (item 8) |

  No other seeded line mentions Rust. `.env.test` keeps `GITAI_BIN=/usr/local/bin/git-ai`.
- Public origin in dev and test: `https://gitai.localtest.me`. `localtest.me` and all its subdomains resolve to `127.0.0.1` in public DNS, so a browser on the host reaches the proxy on port 443. Inside the compose network the proxy also answers to `gitai.localtest.me` through a network alias, so containers (worker, e2e runner, OTel collector) use the same URL.
- Routing (one origin, path-based), copied from 03 §1:

  | Path | Upstream |
  |---|---|
  | `/v1/otlp/*` | api `:8080` (OTLP ingest proxy, default `OTEL_AUTHENTICATOR=proxy`, 09 §10 G33); with `oidc` or `shared`, the OTel Collector OTLP/HTTP with the `/v1/otlp` prefix stripped (Claude Code appends `/v1/metrics`, `/v1/logs`, `/v1/traces` to the endpoint) |
  | `/worker/*`, `/api/*`, `/hooks/*`, `/v1/*`, `/auth/*`, `/healthz`, `/readyz`, `/.well-known/*`, `/downloads/*` | api `:8080` |
  | everything else | web `:3000` |
- Image versions are fixed by 09 §1. Never use `latest`.
- The worker and the e2e runner need the pinned git-ai binary built from upstream commit `cb36be43183841dfb378921eeb167469732667ce`, release mode, with `OSS_BUILD=1` (the official release workflow sets it, so this matches what developers run).
- Containers that call `https://gitai.localtest.me` must trust the dev CA. You generate the CA and certificates with a script and mount them into containers.
- Blob containers (09 §3.6, §10 E2 and G27): `raw`, `cas`, `backups`, `cache` (the PR-attribution cache, T36) and `downloads` (OTel helper binaries). All five are created at startup.
- Some services belong to later tasks: `web/` (T13), `deploy/otel-collector/config.yaml` (T18), `deploy/cube/` (T35), `tests/e2e/Dockerfile` and `tests/mock-github/` (T09), `deploy/client-config/releases/` (T20; the Rust-era build compiled them into the api binary, the TypeScript image copies them in, item 8). You define their compose services and build mounts; the Taskfile (T01) only enables the `web`, `otel` and `cube` profiles once those files exist. Don't create those files.

**Multiple orgs (09 §10 G34, D63).** Add to both env files: `PLATFORM_DATA_ACCESS=full`, `ENTRA_PLATFORM_SUPERUSER_GROUP_ID=platform-superusers` (dev and test), `ENTRA_PLATFORM_OPERATOR_GROUP_ID` and `ENTRA_PLATFORM_ANALYST_GROUP_ID` (test: `platform-operators`, `platform-analysts`; dev: empty). `ORG_ID` and `ORG_NAME` now seed the default org; the test stack creates the second org (`globex`) through T09's fixture.

**Onboarding without directory sync (09 §10 G35, D64).** Add service `mailpit` (`axllent/mailpit:v1.21.8`, SMTP 1025, API and UI 8025; reachable from the host at `http://localhost:8025` through the `host-ports` forwarder, 09 §10 G44). Env (both files): `SMTP_URL=smtp://mailpit:1025`, `EMAIL_FROM=gitai@localtest.me`, `SECRETS_ENCRYPTION_KEY` (fake 32-byte base64), `PLATFORM_SUPERUSER_EMAILS=root@localtest.me`. The test stack also sets `MOCK_OIDC_ISSUER=http://mock-entra:8080/oidc` for T09's mock provider (a test-only variable, 09 §10 G36 item 19). The env table in step 4 lists the dev and test values of every G34 and G35 variable.

**Local and Azure-free testing (09 §10 G38, D66).** Put app services only on network `gitai-internal` (`internal: true`) with the stores and mocks; add service `egress-proxy` (Squid, on `gitai-internal` and `default`, port 3128) with `deploy/compose/egress/squid.conf` and allow-lists `allowlist.test.txt` (empty) and `allowlist.dev.txt` (the firewall allow-list; T42 checks parity with `inventory.json`), selected by `EGRESS_PROFILE` (`test` or `dev`); set `HTTPS_PROXY`, `HTTP_PROXY` and `NO_PROXY` (all compose service names) on app services. Add service `mock-entra` (built from `tests/mock-entra/`, T09) and point the test env's `ENTRA_AUTHORITY_URL`, `GRAPH_API_URL` and `MOCK_OIDC_ISSUER` at it. Add the optional compose profile `waf` (`owasp/modsecurity-crs:4.8.0-nginx-202411071011` in front of Caddy, paranoia level 1, anomaly threshold from T42's policy) and the Taskfile target `test:e2e:waf` (registration line). Implements OPS-020 (partly: the network and proxy) and OPS-022 (partly: the profile).

**Build feedback (09 §10 G43).** `EGRESS_PROFILE` (`dev` or `test`) is in both env files and selects the egress allow-list; values with spaces or `;` are quoted (sourced by `sh`). Healthchecks use what each image has (egress-proxy: bash `/dev/tcp`; waf: `curl` on `/healthz`; cube: node `fetch`); the OTel Collector has none. `task test:e2e:waf` passes `E2E_BASE_URL=https://waf:8443` to the e2e runner.

## You own
- `deploy/compose/compose.yaml` (seeded; edit only the lines in the table in Context)
- `deploy/compose/.env.example` (dev, copied by developers to `.env`, which is git-ignored)
- `deploy/compose/.env.test` (committed; fake secrets only)
- `deploy/compose/Caddyfile`
- `deploy/compose/scripts/make-certs.sh`, `deploy/compose/scripts/entrypoint.sh`
- `deploy/compose/README.md`
- `deploy/compose/egress/` (`squid.conf`, `allowlist.test.txt`, `allowlist.dev.txt`; 09 §10 G38 item 2) and `deploy/compose/waf/` (the `waf` profile's config)
- `deploy/versions.md` (seeded; update)
- `server/Dockerfile` (api and worker images; owned by this task per 09 §10 A6; not seeded, you write it)
- `server/Dockerfile.dockerignore` (BuildKit's ignore file for `server/Dockerfile` with the repo root as context; 09 §10 G43 item 6)

## Interfaces you provide
1. **Compose file** `deploy/compose/compose.yaml`, project name `gitai` (`name: gitai`). Networks (09 §10 G38 item 2, G39): `gitai-internal` (`internal: true`), which every service joins; `default`, which only `egress-proxy`, `caddy` (to publish 443) and the stores `postgres`, `clickhouse` and `azurite` (to publish their host ports for `task test:integration`) also join. App services (api, worker, web, cube, otel-collector, migrate) are on `gitai-internal` only, so their only way out is `egress-proxy`. Services, profiles and ports (the G35 and G38 services follow the table):

   | Service | Profile | Image / build | Port(s) inside network | Healthcheck |
   |---|---|---|---|---|
   | `postgres` | `stores` | `postgres:16` | 5432 (published `5432:5432`) | `pg_isready -U gitai -d gitai` |
   | `clickhouse` | `stores` | `clickhouse/clickhouse-server:25.8` | 8123, 9000 (published `8123:8123`) | `wget -qO- http://127.0.0.1:8123/ping` |
   | `azurite` | `stores` | `mcr.microsoft.com/azure-storage/azurite:3.34.0`, command `azurite-blob --blobHost 0.0.0.0 --blobPort 10000 --location /data --loose --skipApiVersionCheck` | 10000 (published `10000:10000`) | `nc -z 127.0.0.1 10000` |
   | `blob-init` | `stores` | `mcr.microsoft.com/azure-cli:2.67.0`; one-shot: `az storage container create` for `raw`, `cas`, `backups`, `cache`, `downloads` using `BLOB_CONNECTION_STRING` | – | exits 0 |
   | `migrate` | `app` | build `server/Dockerfile` target `api`; command `node server/packages/api/dist/main.js migrate`; one-shot | – | exits 0 |
   | `api` | `app` | build target `api`; command `node server/packages/api/dist/main.js serve` | 8080 | `curl -fsS http://127.0.0.1:8080/healthz` |
   | `worker` | `app` | build target `worker`; command `node server/packages/worker/dist/main.js` | – | none |
   | `caddy` | `app` | `caddy:2.8`; publishes `443:443` only; network alias `gitai.localtest.me` | 443 | `wget -qO- --no-check-certificate https://127.0.0.1/ -O /dev/null -S 2>&1 \| grep -q HTTP/` |
   | `web` | `web` | build context `../../web`, `Dockerfile` (T13), build arg `NEXT_PUBLIC_DEV_AUTH` from the env file | 3000 | `node -e "fetch('http://127.0.0.1:3000/login').then(r=>process.exit(r.status<500?0:1)).catch(()=>process.exit(1))"` |
   | `otel-collector` | `otel` | `otel/opentelemetry-collector-contrib:0.120.0`, `--config=/etc/otelcol/config.yaml --config=/etc/otelcol/auth-${OTEL_AUTHENTICATOR}.yaml` (09 §10 G36 item 15), mounts `../otel-collector/` (T18's `config.yaml` and `auth-*.yaml`); env `SSL_CERT_FILE=/certs/rootCA.pem` | 4317, 4318, 13133 | `wget -qO- http://127.0.0.1:13133/` |
   | `cube` | `cube` | `cubejs/cube:v1.3.0`, mounts `../cube` at `/cube/conf` | 4000, 15432 (SQL API; not published, see `host-ports`) | `wget -qO- http://127.0.0.1:4000/readyz` |
   | `host-ports` | none (always) | `alpine/socat:1.8.0.1`, entrypoint `sh -c`, runs `socat TCP-LISTEN:8025,fork,reuseaddr TCP:mailpit:8025 & socat TCP-LISTEN:15432,fork,reuseaddr TCP:cube:15432 & wait`; on `gitai-internal` and `default` (09 §10 G44 item 2) | `127.0.0.1:8025:8025`, `127.0.0.1:15432:15432` | none |
   | `mock-github` | `test` | build `../../tests/mock-github` (T09) | 8080 | `wget -qO- http://127.0.0.1:8080/_mock/health` |
   | `e2e-runner` | `test` | build context repo root, dockerfile `tests/e2e/Dockerfile` (T09); `profiles: [test]`; started only with `docker compose run` | – | – |
   | `mock-entra` | `test` | build `../../tests/mock-entra` (T09) | 8080 | `wget -qO- http://127.0.0.1:8080/_mock/health` |
   | `mailpit` | `app` | `axllent/mailpit:v1.21.8` (09 §10 G35 item 10) | 1025 (SMTP), 8025 (API and UI; not published, the `host-ports` forwarder exposes it on `127.0.0.1:8025`, 09 §10 G44) | `wget -qO- http://127.0.0.1:8025/api/v1/info` |
   | `egress-proxy` | `app` | `ubuntu/squid:6.6-24.04_beta`; mounts `./egress/`; allow-list `allowlist.${EGRESS_PROFILE}.txt` (09 §10 G38 item 2) | 3128 | `nc -z 127.0.0.1 3128` |
   | `waf` | `waf` (optional) | `owasp/modsecurity-crs:4.8.0-nginx-202411071011` in front of `caddy`, paranoia level 1, anomaly threshold from T42's policy (09 §10 G38 item 5) | 8443 | `wget -qO- --no-check-certificate https://127.0.0.1:8443/ -S 2>&1 \| grep -q HTTP/` |

   Dependencies: `blob-init` after `azurite` healthy; `migrate` after `postgres`+`clickhouse` healthy and `blob-init` completed; `api` and `worker` after `migrate` `service_completed_successfully`; `caddy` after nothing (it proxies lazily); `cube` after `clickhouse` healthy; `otel-collector` after `clickhouse` healthy **and** `api` healthy (in `oidc` mode it fetches the api's OIDC discovery and JWKS at startup, 09 §10 F3; harmless in `proxy` mode).
2. **Volumes**: `pgdata` → postgres data; `chdata` → `/var/lib/clickhouse`; `azurite` → `/data`; `mirrors` → worker `/var/lib/gitai/mirrors`; `remotes` → worker **and** e2e-runner `/remotes` (bare repos used as fake GitHub remotes, `GITHUB_GIT_URL_TEMPLATE=file:///remotes/{full_name}.git`).
3. **Bind mounts** (read-only) on `migrate`, `api`, `worker`, `e2e-runner`, `caddy`, `otel-collector`: `./certs:/certs:ro`. On `api`, `worker`, `e2e-runner`, `mock-github`: `../../tests/fixtures:/fixtures:ro`. On `e2e-runner`: `../..:/work` (the repo) with `working_dir: /work`, and env `UV_PROJECT_ENVIRONMENT=/opt/venv` (the host `.venv` is a symlink that doesn't exist inside the container) and `E2E_CLIENT_GITAI_BIN: ${E2E_CLIENT_GITAI_BIN:-}` (passed through from the host; a path inside the container, under `/work`; 09 §10 G21, used by T09 and T44).
4. **Environment files**. Both list every variable in 09 §7 and §10 F2. All app services and `otel-collector` use `env_file: ${GITAI_ENV_FILE:-.env}`; the Taskfile passes `--env-file`, so also set `GITAI_ENV_FILE` inside each env file to its own name. Values:

   | Variable | `.env.example` (dev) | `.env.test` |
   |---|---|---|
   | `APP_ENV` | `dev` | `test` |
   | `PUBLIC_BASE_URL` | `https://gitai.localtest.me` | same |
   | `ORG_ID` | `01920000-0000-7000-8000-000000000001` | same |
   | `ORG_NAME` | `Example Org (dev)` | `Acme (test)` |
   | `PLATFORM_DATA_ACCESS` | `full` | `full` |
   | `ENTRA_PLATFORM_SUPERUSER_GROUP_ID` | `platform-superusers` | `platform-superusers` |
   | `ENTRA_PLATFORM_OPERATOR_GROUP_ID`, `ENTRA_PLATFORM_ANALYST_GROUP_ID` | empty | `platform-operators`, `platform-analysts` |
   | `PLATFORM_SUPERUSER_EMAILS` | `root@localtest.me` | `root@localtest.me` |
   | `SMTP_URL`, `EMAIL_FROM` | `smtp://mailpit:1025`, `gitai@localtest.me` | same |
   | `SECRETS_ENCRYPTION_KEY_PREVIOUS` | empty (rotation only, 09 §10 G36) | empty |
   | `SECRETS_ENCRYPTION_KEY` | `ZGV2LXNlY3JldHMtZW5jcnlwdGlvbi1rZXktMDAwMDA=` (fake, 32 bytes base64) | `dGVzdC1zZWNyZXRzLWVuY3J5cHRpb24ta2V5LTAwMDA=` (fake) |
   | `MOCK_OIDC_ISSUER` (test only, 09 §10 G36 item 19) | not set | `http://mock-entra:8080/oidc` |
   | `LOG_LEVEL` | `info` | `debug` |
   | `DATABASE_URL` | `postgres://gitai_app:gitai_app@postgres:5432/gitai` (runtime login, created by the api's `migrate` subcommand, 09 §10 G24) | same |
   | `MIGRATE_DATABASE_URL` | `postgres://gitai:gitai@postgres:5432/gitai` (schema owner = the compose superuser) | same |
   | `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`, `CLICKHOUSE_DB` | `http://clickhouse:8123`, `gitai`, `gitai`, `gitai` | same |
   | `CLICKHOUSE_TCP_ENDPOINT` | `tcp://clickhouse:9000` | same |
   | `CLICKHOUSE_PG_HOST` | `postgres` | same |
   | `CLICKHOUSE_PG_USER`, `CLICKHOUSE_PG_PASSWORD` | `gitai_dict`, `gitai_dict` (read-only dictionary login; the api's `migrate` subcommand creates it, 09 §10 G23) | same |
   | `BLOB_CONNECTION_STRING` | Azurite's well-known dev string with `BlobEndpoint=http://azurite:10000/devstoreaccount1;` | same |
   | `BLOB_CONTAINER_RAW`, `_CAS`, `_BACKUPS`, `_CACHE`, `_DOWNLOADS` | `raw`, `cas`, `backups`, `cache`, `downloads` (09 §10 G7, G27) | same |
   | `ENTRA_*` (tenant, client id and secret, group ids, team prefix, licence group) | empty | fake values: `ENTRA_TENANT_ID=00000000-0000-0000-0000-00000000e17a`, `ENTRA_CLIENT_ID=test-entra-client`, `ENTRA_CLIENT_SECRET=test-entra-secret`, `ENTRA_ADMIN_GROUP_ID=grp-admins`, `ENTRA_MANAGER_GROUP_ID=grp-managers`, `ENTRA_TEAM_GROUP_PREFIX=team-`, `ENTRA_CLAUDE_LICENCE_GROUP_ID=grp-claude` (09 §10 G38 item 3) |
   | `ENTRA_AUTHORITY_URL` | empty (derived from the tenant) | `http://mock-entra:8080/00000000-0000-0000-0000-00000000e17a/v2.0` |
   | `GRAPH_API_URL` | `https://graph.microsoft.com/v1.0` | `http://mock-entra:8080/graph/v1.0` |
   | `DEV_AUTH`, `NEXT_PUBLIC_DEV_AUTH` | `1`, `1` | `1`, `1` |
   | `OAUTH_TOKEN_SIGNING_SECRET` | `dev-oauth-signing-secret-change-me-0000000` (≥ 32 bytes) | `test-oauth-signing-secret-0000000000000000` (≥ 32 bytes) |
   | `GITHUB_APP_ID` | empty | `12345` |
   | `GITHUB_APP_PRIVATE_KEY_PATH` | empty | `/fixtures/github/test-app-key.pem` (file created by T22) |
   | `GITHUB_WEBHOOK_SECRET` | `dev-webhook-secret` | `test-webhook-secret` |
   | `GITHUB_API_URL`, `GITHUB_GRAPHQL_URL` | `https://api.github.com`, `https://api.github.com/graphql` | `http://mock-github:8080`, `http://mock-github:8080/graphql` |
   | `GITHUB_OAUTH_BASE_URL` | empty (default `https://github.com`) | `http://mock-github:8080` |
   | `GITHUB_GIT_URL_TEMPLATE` | default (unset) | `file:///remotes/{full_name}.git` |
   | `GITHUB_ORG_LOGIN` | empty | `acme` |
   | `GITHUB_ENTERPRISE_SLUG` | empty | empty |
   | `GITHUB_OAUTH_CLIENT_ID`, `_SECRET`, `GITHUB_SAML_TOKEN` | empty | `test-oauth-client`, `test-oauth-secret`, `test-saml-token` |
   | `CUBE_URL`, `CUBE_API_SECRET` | `http://cube:4000`, `dev-cube-secret-change-me-32bytes!!` | same |
   | `CUBEJS_DB_TYPE`, `CUBEJS_DB_HOST`, `CUBEJS_DB_PORT`, `CUBEJS_DB_NAME`, `CUBEJS_DB_USER`, `CUBEJS_DB_PASS`, `CUBEJS_API_SECRET`, `CUBEJS_DEV_MODE`, `CUBEJS_SCHEMA_PATH` | `clickhouse`, `clickhouse`, `8123`, `gitai`, `gitai`, `gitai`, same value as `CUBE_API_SECRET`, `false`, `model` | same |
   | `OTEL_AUTHENTICATOR` | `proxy` | `proxy` |
   | `OTEL_PROXY_TOKEN` | `dev-otel-proxy-token-0000000000000000` | `test-otel-proxy-token-000000000000000` |
   | `OTEL_COLLECTOR_URL` | `http://otel-collector:4318` | same |
   | `OTEL_SHARED_TOKEN` | `dev-otel-token` | `test-otel-token` |
   | `OTEL_JWT_PRIVATE_KEY_PATH` | `/certs/otel-jwt.pem` | same |
   | `OTEL_TOKEN_TTL_SECONDS` | `3600` | `3600` |
   | `MIRROR_ROOT` | `/var/lib/gitai/mirrors` | same |
   | `GITAI_BIN` | `/usr/local/bin/git-ai` | same |
   | `GITAI_SERVICE_API_KEY` | `gai_devServiceKey000000000000000000000000000` | `gai_testServiceKey00000000000000000000000000` |
   | `GITAI_PINNED_VERSION` | `v1.7.7` | same |
   | `WORKER_CONCURRENCY` | `4` | `2` |

   Comments in both files: "Fake values only. Never put real secrets here." and, next to `OTEL_SHARED_TOKEN`: "Used only in `shared` mode (`auth-shared.yaml`); in `proxy` and `oidc` mode the pilot shared token is a JWT minted by `mint-otel-token --shared` (T19; 09 §10 G36 item 15)." and next to `OTEL_PROXY_TOKEN`: "api-to-collector secret, `proxy` mode only; fake."
5. **Certificates** — `deploy/compose/scripts/make-certs.sh` (run by `task certs`), idempotent, writes into `deploy/compose/certs/`:
   - `rootCA.pem` (the CA certificate containers must trust)
   - `gitai.localtest.me.pem`, `gitai.localtest.me-key.pem` (SAN: `gitai.localtest.me`, `localhost`, `127.0.0.1`, `waf`; 09 §10 G43 item 8)
   - `otel-jwt.pem` (RSA 2048 private key for T19; `openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048`)

   If `mkcert` is on `PATH`, use it (`mkcert -install` is optional, for browser trust) and copy `$(mkcert -CAROOT)/rootCA.pem`. Otherwise generate a CA and leaf certificate with `openssl` (CI has no mkcert). Skip any file that already exists and print `<file> exists, skipping`.
6. **Entrypoint** `deploy/compose/scripts/entrypoint.sh` (seeded; rewrite), copied into the image and used as `ENTRYPOINT ["/usr/bin/tini","--","/usr/local/bin/entrypoint.sh"]`. The image runs as a non-root user (09 §10 TS9), so the script cannot run `update-ca-certificates`. Instead: if `/certs/rootCA.pem` exists, build a combined bundle `cat /etc/ssl/certs/ca-certificates.crt /certs/rootCA.pem > /tmp/gitai-ca-bundle.crt` and `export SSL_CERT_FILE=/tmp/gitai-ca-bundle.crt NODE_EXTRA_CA_CERTS=/certs/rootCA.pem GIT_SSL_CAINFO=/tmp/gitai-ca-bundle.crt` (Node reads `NODE_EXTRA_CA_CERTS`; the pinned `git-ai` binary and `git` read the bundle); otherwise `export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt`; then `exec "$@"`. It must work as an unprivileged user and with a read-only root file system except `/tmp`.
7. **Caddyfile**:
   ```
   {
     auto_https disable_redirects
   }
   (otlp-proxy) {
     request_body {
       max_size 16MB
     }
     reverse_proxy api:8080
   }
   (otlp-oidc) {
     uri strip_prefix /v1/otlp
     reverse_proxy otel-collector:4318
   }
   (otlp-shared) {
     import otlp-oidc
   }
   gitai.localtest.me, localhost {
     tls /certs/gitai.localtest.me.pem /certs/gitai.localtest.me-key.pem
     route {
       handle /v1/otlp/* {
         import otlp-{$OTEL_AUTHENTICATOR}
       }
       @api path /worker/* /api/* /hooks/* /v1/* /auth/* /healthz /readyz /.well-known/* /downloads/*
       handle @api {
         request_body {
           max_size 64MB
         }
         reverse_proxy api:8080
       }
       handle {
         reverse_proxy web:3000
       }
     }
   }
   ```
   OTLP goes to the api's proxy by default (`OTEL_AUTHENTICATOR=proxy`, 09 §10 G33) or, in `oidc` and `shared` mode, to the collector with the `/v1/otlp` prefix stripped. Caddy substitutes `{$OTEL_AUTHENTICATOR}` when it loads the file, so the `caddy` service needs the env file too. `route` keeps the order (OTLP before the `/v1/*` api rule). `max_size 64MB` on the api handler because metrics batches can be large. Port 80 is not published, so plain HTTP is never served on the public name (NFR-012).
8. **`server/Dockerfile`** (not seeded; build context = repo root; compose sets `context: ../..`, `dockerfile: server/Dockerfile`; 09 §1 "Container images"). `# syntax=docker/dockerfile:1.7`. Stages, in order:
   - `gitai-bin` (unchanged from `reference-rust-build/Dockerfile.rust`): `FROM rust:1.90-bookworm`; `apt-get install -y pkg-config libssl-dev`; `ARG GITAI_REV=cb36be43183841dfb378921eeb167469732667ce` (CI reads this line, T01 item 9); `RUN OSS_BUILD=1 cargo install --locked --git https://github.com/git-ai-project/git-ai --rev $GITAI_REV --root /opt/git-ai git-ai`. Output `/opt/git-ai/bin/git-ai`.
   - `build`: `FROM node:22-bookworm` (the full image has the C toolchain; use the patch recorded in `.nvmrc`, for example `node:22.x.y-bookworm`); install Rust with rustup at exactly 1.90.0, minimal profile (`curl https://sh.rustup.rs -sSf | sh -s -- -y --default-toolchain 1.90.0 --profile minimal`) and `apt-get install -y pkg-config libssl-dev`; `corepack enable` (pnpm version from `packageManager`); copy `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`, `.nvmrc`, `rust-toolchain.toml`, `tsconfig.base.json`, `tsconfig.build.json` and every `server/packages/*/package.json`; `pnpm install --frozen-lockfile` with a pnpm store cache mount (the build must pass with `web/` absent from the context; if the lockfile lists web importers, use `--filter "./server/packages/**"` and record the working form); copy `server/packages/`; `pnpm --filter @gitai/native build:release` (a cargo registry and target cache mount is allowed); `pnpm exec tsc -b tsconfig.build.json`. Result: each package's `dist/` and the native `.node` file for the build platform (`linux-x64-gnu` or `linux-arm64-gnu`; no musl).
   - `prod-deps`: `FROM node:22-bookworm-slim` (same patch as `build`); `corepack enable`; copy the manifests as in `build`; `pnpm install --frozen-lockfile --prod --ignore-scripts` limited to the server packages. No `devDependencies`, no `@napi-rs/cli`, no TypeScript.
   - `runtime`: `FROM node:22-bookworm-slim`; `apt-get install -y --no-install-recommends ca-certificates curl git tini`; `git config --system safe.directory '*'` (bare repos on the shared `/remotes` volume are written by other users, and `git` refuses them otherwise); copy `/opt/git-ai/bin/git-ai` from `gitai-bin` to `/usr/local/bin/git-ai`; `ENV GITAI_BIN=/usr/local/bin/git-ai NODE_ENV=production NODE_USE_ENV_PROXY=1`; `WORKDIR /app`; copy `/app/node_modules` from `prod-deps`, and from `build` each `server/packages/<pkg>/package.json`, `dist/` (for `core`, `compat`, `gitops`, `api`, `worker`) and `server/packages/native/{index.js,index.d.ts,package.json,*.node}`, keeping the layout `/app/server/packages/<pkg>/...` so `node server/packages/api/dist/main.js migrate` (09 §5.0) works with `WORKDIR /app`; copy `server/migrations/` to `/app/server/migrations/` (T04's runner applies them); if `deploy/client-config/` exists in the context copy it to `/app/deploy/client-config/` using `RUN --mount=type=bind,source=deploy,target=/ctx` and a conditional `cp -r` (so a missing directory does not fail the build; 09 §10 F3, T20); copy `deploy/compose/scripts/entrypoint.sh` to `/usr/local/bin/entrypoint.sh`; create the runtime user `gitai` (uid and gid 10001) and `mkdir -p /var/lib/gitai/mirrors && chown 10001:10001 /var/lib/gitai/mirrors`; `USER 10001`; `ENTRYPOINT ["/usr/bin/tini","--","/usr/local/bin/entrypoint.sh"]`. One image, two commands (09 §1).
   - `api`: `FROM runtime`; `EXPOSE 8080`; `CMD ["node","server/packages/api/dist/main.js","serve"]`.
   - `worker`: `FROM runtime`; `CMD ["node","server/packages/worker/dist/main.js"]`.
   Both targets contain the same files (the image is one image; only `CMD` differs). No shell-string process calls in `CMD` or `ENTRYPOINT` (09 §10 TS9).
9. **`deploy/versions.md`**: a table of every image and tool version actually used (09 §1), the Docker Compose version tested, and the date checked.

## Interfaces you consume
- T01's Taskfile targets and profile names. Don't change the Taskfile beyond a registration line (09 §10 A4); if it needs more, report it.
- `pnpm-lock.yaml`, the `@gitai/native` skeleton and `rust-toolchain.toml` from T01; `server/migrations/` (seeded; the image carries it).
- T01's skeletons: `server/packages/api/src/main.ts` and `worker/src/main.ts` print one line and exit 0, so until T08 and T05 land `node server/packages/api/dist/main.js serve` and `... migrate` don't exist (the skeleton exits 0). So in this task `api` will not become healthy. That is expected; see Definition of done.

## Steps
0. Run the "Tests to write" checks against the seeded files before changing anything, so you know what already holds.
1. `make-certs.sh` is seeded: run it twice and confirm the second run changes nothing. Edit it only if a check fails.
2. Rewrite `entrypoint.sh` as in item 6 (bash, `set -e`), executable (`chmod +x`, commit the mode).
3. Write `server/Dockerfile.dockerignore` (`**/node_modules`, `**/dist`, `**/*.tsbuildinfo`, `server/packages/native/target`, `server/packages/native/*.node`, `web`, `tests`, `docs`, `.git`; a plain `server/.dockerignore` is ignored with the repo root as context; keep `deploy/`, `server/migrations/` and the lockfiles in the context). Write `server/Dockerfile` as in item 8.
4. Caddyfile, env files and `compose.yaml` are seeded: apply the edits in the Context table (commands, `NODE_USE_ENV_PROXY`, comments). Run the env-file completeness check.

5. Update `deploy/compose/README.md` (the two lines in the Context table, the new image checks).
6. Update `deploy/versions.md` (Node image patch, pnpm version, Rust marked as native-addon and git-ai build only, Compose version tested, date).
7. Run every check in "Tests to write" and every command in "Definition of done".

## Rules and edge cases
- `docker compose up --wait` must not fail because a one-shot service exited. If your Compose version treats exited one-shots as failures under `--wait`, exclude them from the wait by giving them no healthcheck and making dependants use `condition: service_completed_successfully` (Compose v2.24+ handles this). Record the Compose version you tested in `deploy/versions.md`.
- Don't publish api, worker, web, cube or collector ports on the host: everything goes through Caddy on 443. Exception: stores publish their ports for `task test:integration`, which runs `cargo test` on the host.
- On Apple Silicon, all images listed have arm64 variants; don't add `platform:` overrides. The `build` stage then produces the `linux-arm64-gnu` addon natively; never cross-compile and never use a musl base image (09 §1).
- The api and worker run as uid 10001, not root (09 §10 TS9). Anything they write must be under `/tmp` or a volume the image created with that owner (`/var/lib/gitai/mirrors`). The `remotes` volume is written by the e2e runner as another user, which is why the image sets `safe.directory '*'`.
- Outbound HTTP from Node goes through the egress proxy only when `NODE_USE_ENV_PROXY=1` is set and the Node patch supports it (verified on v22.23.5, 09 §10.8 TS12: set `NODE_OPTIONS=--disable-warning=UNDICI-EHPA` as well, allow `CONNECT` to ports 80 and 443 in the Squid rules, and keep `.nvmrc` at that patch or a later 22.x). Connections to compose services stay direct because of `NO_PROXY`.
- The ClickHouse container needs `ulimits: nofile: {soft: 262144, hard: 262144}` and env `CLICKHOUSE_DEFAULT_ACCESS_MANAGEMENT=1` so T04 can create roles (the quarantine admin role, D34).
- Never commit `deploy/compose/certs/` or `deploy/compose/.env`. `task secrets:scan` (T01) must still pass after your change.

## Tests to write
Shell checks (document them in the README and run them):

| Check | Command | Expected |
|---|---|---|
| Config valid | `docker compose -f deploy/compose/compose.yaml --env-file deploy/compose/.env.test --profile '*' config -q` | exit 0 |
| Env files complete (PLT-014 AC2) | for each variable name in item 4: `grep -q "^NAME=" deploy/compose/.env.test && grep -q "^NAME=" deploy/compose/.env.example` (a short loop in the README) | every name found in both files |
| Certs idempotent | `bash deploy/compose/scripts/make-certs.sh && bash deploy/compose/scripts/make-certs.sh` | second run prints `<file> exists, skipping` for each file; `sha256sum` of every file unchanged |
| Stores healthy (OPS-001) | `task stack:stores` | postgres, clickhouse, azurite healthy; blob-init exited 0 |
| Containers exist (PLT-021 AC1) | `docker compose ... run --rm blob-init az storage container list --connection-string "$BLOB_CONNECTION_STRING" -o tsv` | lists `raw`, `cas`, `backups`, `cache`, `downloads` |
| Images build (OPS-002, CMP-007) | `docker compose ... build migrate api worker` | succeeds; `docker run --rm --entrypoint git-ai gitai-worker --version` prints `1.7.7` |
| Node and user (09 §10 TS9) | `docker run --rm --entrypoint sh gitai-api -c 'node --version; id -u; echo $GITAI_BIN; echo $NODE_USE_ENV_PROXY'` | `v22.x`, `10001`, `/usr/local/bin/git-ai`, `1` |
| Native addon loads (T01 skeleton) | `docker run --rm --entrypoint node gitai-worker --input-type=module -e "import('@gitai/compat').then(m=>console.log(m.METRICS_API_VERSION))"` run from `/app` | prints `1` (proves the `.node` file and the upstream crate are in the image) |
| No dev dependencies (image size) | `docker run --rm --entrypoint sh gitai-api -c 'ls node_modules/.bin \| grep -c -E "tsc\|vitest\|eslint"'` | `0` |
| Entrypoint works non-root | `docker run --rm -v "$PWD/deploy/compose/certs:/certs:ro" --entrypoint /usr/local/bin/entrypoint.sh gitai-api sh -c 'echo $SSL_CERT_FILE; echo $NODE_EXTRA_CA_CERTS'` | `/tmp/gitai-ca-bundle.crt` and `/certs/rootCA.pem`, exit 0 |
| TLS works (NFR-012) | with `caddy` up: `curl --cacert deploy/compose/certs/rootCA.pem -s -o /dev/null -w '%{http_code}' https://gitai.localtest.me/healthz` | `502` (api not serving yet) — proves TLS and routing; becomes `200` after T08 |
| No plain HTTP (NFR-012) | `curl -s -o /dev/null -w '%{http_code}' http://gitai.localtest.me/healthz` | connection refused (curl exit code 7) |
| OTLP route | `curl --cacert … -s -o /dev/null -w '%{http_code}' -X POST https://gitai.localtest.me/v1/otlp/v1/metrics` | default `proxy` mode: `502` until T08 (api upstream), then `501` from the api stub until T19, then `401` without a token; in `oidc` or `shared` mode `502` until T18 |
| No `latest` tags (OPS-002) | `grep -n ':latest' deploy/compose/compose.yaml server/Dockerfile` | no output |
| Mailpit UI from the host (09 §10 G44) | `task stack:up`, then `curl -s http://localhost:8025/api/v1/info` | JSON with Mailpit's version |
| Cube SQL port from the host (09 §10 G44) | with the `cube` profile up, `nc -z 127.0.0.1 15432` | exit 0 |

## Definition of done
- [ ] All checks listed in "Tests to write" exist in `deploy/compose/README.md` and pass on Linux (CI). The macOS run is done by the I1 integrator (09 §10 G44 item 1).
- [ ] `task stack:stores` then `psql postgres://gitai:gitai@localhost:5432/gitai -c 'select 1'` and `curl -s 'http://localhost:8123/?query=select%201' -u gitai:gitai` both print `1`.
- [ ] The api and worker image contains `/usr/local/bin/git-ai` built from rev `cb36be43…` in release mode with `OSS_BUILD=1` (the `git-ai --version` output is in the PR Evidence block), runs Node 22 as uid 10001, and loads the native addon (the checks in "Tests to write").
- [ ] `grep -niE 'rust|cargo|gitai-api |gitai-worker |include_bytes' deploy/compose/compose.yaml deploy/compose/README.md deploy/compose/.env.example deploy/compose/.env.test deploy/compose/scripts/*` prints nothing except the allowed words in `versions.md` (the old binary names are gone from every compose line).
- [ ] `deploy/versions.md` lists every image with the exact tag used and the Compose version tested.
- [ ] `task secrets:scan` exits 0.
- [ ] 09 §9 items 1, 6, 7 hold.
- [ ] Hand-off notes filled in; the PR description lists the Implements IDs and its Evidence block is the real, unedited output of the commands above, run on a committed tree (never retyped or summarised).

## Out of scope
- The api, worker, web, collector and Cube **contents** (T08, T05, T13, T18, T35). The e2e runner and mock GitHub images (T09).
- Production deployment (T42).

## Hand-off notes
- T09: the `e2e-runner` service expects `tests/e2e/Dockerfile` at build context = repo root, the repo mounted at `/work`, `/remotes` shared with the worker, `/certs` and `/fixtures` mounted, `UV_PROJECT_ENVIRONMENT=/opt/venv`. The `mock-github` service expects `tests/mock-github/Dockerfile` serving on port 8080 with `GET /_mock/health`. Graph routes for tests live under `/graph/v1.0/…` on the mock (`GRAPH_API_URL` in `.env.test`), and GitHub OAuth routes at the mock's root (`GITHUB_OAUTH_BASE_URL`).
- T09 should reuse the `gitai-bin` stage pattern (same `GITAI_REV`, `OSS_BUILD=1`, release) so the e2e CLI and the worker's CLI are byte-identical builds of the same commit.
- T08: compose runs `node server/packages/api/dist/main.js serve` and `... migrate` (WORKDIR `/app`); the healthcheck hits `/healthz` on port 8080. `main.ts` must read the proxy variables through Node's built-in support (`NODE_USE_ENV_PROXY`), not its own HTTP agent.
- T05: compose runs `node server/packages/worker/dist/main.js` with no arguments, so the worker entry file must be `server/packages/worker/src/main.ts`.
- T18 and T35: your services start automatically once `deploy/otel-collector/config.yaml` or `deploy/cube/model/` exist. The collector gets `OTEL_AUTHENTICATOR`, `CLICKHOUSE_TCP_ENDPOINT`, the dev CA through `SSL_CERT_FILE=/certs/rootCA.pem`, and waits for the api to be healthy. Cube gets every `CUBEJS_*` variable T35 lists.
- T13: the `web` service builds `web/Dockerfile`, receives build arg `NEXT_PUBLIC_DEV_AUTH`, and must listen on port 3000.
- T19: the OTel JWT private key is at `/certs/otel-jwt.pem` in dev and test.
- T20: the image copies `deploy/client-config/` (when present) to `/app/deploy/client-config/`; read it from there at runtime (see "TypeScript notes and open questions" item 4).
- T36 and T42: the `cache` container exists in dev and test.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
1. **Image shape.** 09 §1 says "one image, two commands" but compose (seeded, tested) builds two targets, `api` and `worker`. Suggested default (applied above): both targets come from one `runtime` stage and contain identical files; only `CMD` differs. If a single target is wanted, compose's two `target:` lines change.
2. **Worker entry file.** 09 §2 and §5.0 name `server/packages/api/dist/main.js` (with `migrate`) but not a worker entry. Suggested default: `server/packages/worker/src/main.ts` (compiled to `dist/main.js`), which T01 already creates as a skeleton. T05 keeps that path or amends compose.
3. **Egress proxy for Node (not covered by 09).** Node's built-in `fetch` ignores `HTTPS_PROXY`, while 09 §10 G38 puts app containers on an internal network whose only way out is the egress proxy. RESOLVED (09 §10.8 TS12, verified on Node v22.23.5): `NODE_USE_ENV_PROXY=1` makes built-in `fetch` honour `HTTP(S)_PROXY` and `NO_PROXY`; this task sets it in `x-proxy-env` and in the image, plus `NODE_OPTIONS=--disable-warning=UNDICI-EHPA`. Plain-http targets are also tunnelled with `CONNECT host:80`, so the Squid rules must allow ports 80 and 443 for allowed hosts, and `NO_PROXY` must list every internal compose host. No `undici` dependency. The worker's subprocesses (`git`, `git-ai`) get the proxy variables only if `@gitai/gitops` and `GitAiRunner` pass them (the `GitAiRunner` env list in 09 §5.4 does not include them): follow-up for T06 and T07 for the `dev` profile.
4. **Client-config releases (T20).** The Rust-era build embedded `deploy/client-config/releases/` into the api binary (09 §10 F3). A Node image has no embedding step. Suggested default: copy `deploy/client-config/` into the image at `/app/deploy/client-config/` (the Dockerfile does it when the directory exists) and T20 reads it from the `CLIENT_CONFIG_DIR` variable (RESOLVED: 09 §10.8 TS12 adds the variable `CLIENT_CONFIG_DIR` (default `/app/deploy/client-config`) and T20 reads it.
5. **Non-root and CA trust.** The Rust-era entrypoint ran as root and called `update-ca-certificates`. 09 §10 TS9 requires a non-root user, so the entrypoint now writes a combined bundle under `/tmp` and sets `SSL_CERT_FILE`, `NODE_EXTRA_CA_CERTS` and `GIT_SSL_CAINFO`. T42's Helm chart (seeded, built for the Rust image) should be checked by T42's owner for `runAsNonRoot`, a writable `/tmp` and the new `CMD` lines; this task does not edit `deploy/helm/`.
6. **`gitai-api` binary name in seeded docs.** Seeded Helm and Bicep files under `deploy/helm/` and `deploy/infra/` may still call `gitai-api` or `gitai-worker`; they are T42's. Reported here so the integrator greps for them.
7. **`task migrate` spelling.** T01's Taskfile runs the dev form (`pnpm --filter @gitai/api exec tsx src/main.ts migrate`); `AGENTS.md` §3 shows the built form. Both are in 09 §5.0, and compose uses the built form.

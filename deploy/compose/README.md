# Dev and test stack

One compose file (`compose.yaml`, project `gitai`, or `gitai-<STACK_ID>` with a stack id, see "Parallel isolated stacks") runs the dev stack and the test stack behind
`https://gitai.localtest.me` (the git-ai CLI refuses non-HTTPS OAuth). Owned by T02.

## Prerequisites
Docker Desktop, OrbStack or Docker Engine 24+ with Compose v2.24+, [go-task](https://taskfile.dev), and optionally
[mkcert](https://github.com/FiloSottile/mkcert) (for browser trust; without it `make-certs.sh` uses openssl).

## First run
```sh
task certs                                            # CA and leaf certificates in deploy/compose/certs/ (git-ignored)
cp deploy/compose/.env.example deploy/compose/.env    # dev env; never commit .env
task stack:up                                         # dev stack
task stack:down                                       # stop everything and remove volumes
task stack:stores                                     # Postgres, ClickHouse, Azurite (and the blob containers) only
task stack:test                                       # test stack: fake secrets, mocks, Mailpit, egress denied
```
`web`, `otel-collector` and `cube` start once `web/package.json`, `deploy/otel-collector/config.yaml` and
`deploy/cube/model/` exist (T13, T18, T35); until the api's `serve` subcommand exists (T08) the `api` is not healthy.

## Parallel isolated stacks (STACK_ID)
Every agent and the orchestrator runs its own stack, so nobody waits for a lock. Set a short lowercase id (letters, digits, `-`, at most 16 characters) in the shell
that runs Docker work, for example `export STACK_ID=t23`. Every `task` stack target then uses it, with no other change:
`stack:stores`, `stack:up`, `stack:test`, `stack:down`, `test:integration`, `test:e2e`, `test:e2e:waf`, `db:types`, `migrate`.

| | `STACK_ID` unset (default) | `STACK_ID=t23` |
|---|---|---|
| Compose project | `gitai` | `gitai-t23` (containers, the `gitai-internal` and `default` networks and the volumes `pgdata`, `chdata`, `azurite`, `mirrors`, `remotes`, `egress-log` are prefixed by it) |
| Host ports | 5432, 8123, 10000, 443, 8025, 15432, 8443 | each default port plus one offset |
| Offset | 0 | `1000 + (cksum(STACK_ID) mod 800) * 10` (1000 to 8990), or `STACK_PORT_OFFSET=<n>` |

`task stack:id` prints the project and the ports for the current id; `task stack:ls` lists every running gitai project with its host ports.
`task test:integration`, `task migrate` and `task db:types` point the host-side URLs at the shifted ports, so tests need no edit
(`task test:integration -- server/packages/core` filters files). The e2e runner runs inside the project's own network, where `https://gitai.localtest.me`,
`postgres:5432` and the rest are unchanged. `deploy/compose/certs/` is mounted read-only into every stack (each worktree has its own copy: run `task certs`
once per worktree, it is idempotent) and, like `.env` (copy it from `.env.example`), is git-ignored.

- `task stack:up`, `stack:stores` and `stack:test` stop with a clear error when a host port of this stack is already taken by something else
  (`host port 6702 (PG) is already in use ... STACK_ID=t23`): pick another id or set `STACK_PORT_OFFSET`. They print a warning (never block) when 3 or more
  other gitai stacks already run: one stack costs about 1 GB idle and 1.5 GB while tests run, and Docker has 8 GB, so keep at most **3 concurrent stacks**
  (stores-only stacks are cheap, about 0.3 GB).
- `task stack:down` removes only the project of the current id (`down -v`). In a linked git worktree it refuses to run without `STACK_ID`, because it would
  remove the default stack other agents may use (`STACK_DOWN_DEFAULT=1` overrides, only while holding the old lock). There is deliberately no "down all".
- Images are named per project (`gitai-t23-api`, ...): two worktrees hold different source, so a shared tag would let one agent's `up` pick up another's build.
  The BuildKit layer cache is shared, so a second stack of the same source rebuilds from cache in seconds and the layers are stored once. Two stacks building at
  the same time are safe (separate tags, shared cache). Remove a finished stack's images with `docker image rm gitai-t23-api gitai-t23-migrate gitai-t23-worker ...`.
- The old shared lock (`<git common dir>/docker.lock`, absolute path) is only for work on the default stack (`STACK_ID` unset).
- `sh deploy/compose/scripts/check-stack-isolation.sh [--tests] [idA idB]` starts the stores of two throw-away ids, proves they share no project, network,
  volume or host port and publish no default port, optionally runs a core and a worker integration subset in them at the same time, and removes only those two ids.

## URLs
(default ports; add the offset for a stack id, see `task stack:id`)
- `https://gitai.localtest.me` (Caddy, the only published app port, 443)
- ClickHouse `http://localhost:8123/play`, Postgres `localhost:5432` (`gitai`/`gitai`), Azurite `localhost:10000`
- Mailpit UI and API `http://127.0.0.1:8025` and Cube SQL `127.0.0.1:15432`, both through the `host-ports` forwarder (09 G44). Inside the network: `smtp://mailpit:1025`, `http://mailpit:8025`, `cube:15432`. Cube answers only when its profile is up.
- WAF profile: `https://localhost:8443` from the host, `https://waf:8443` inside the network

## Network
`mailpit` and `cube` publish nothing; `host-ports` (socat, no outbound connections) is on both networks and forwards 8025 and 15432 to `127.0.0.1`.
App services sit only on `gitai-internal` (`internal: true`). The way out is `egress-proxy` (Squid); its allow-list is
`egress/allowlist.${EGRESS_PROFILE}.txt` (`test` is empty, `dev` holds the firewall hosts). Node's `fetch` uses the proxy only with `NODE_USE_ENV_PROXY=1` (set in the image and in `x-proxy-env`) and tunnels plain http through `CONNECT host:80`, so Squid allows `CONNECT` to ports 80 and 443. Denied requests are logged in
`docker logs gitai-egress-proxy-1` (`gitai-<STACK_ID>-egress-proxy-1` with a stack id).

## Checks
Run from the repo root. `C="docker compose -f deploy/compose/compose.yaml --env-file deploy/compose/.env.test --profile stores --profile app"`.

| Check | Command | Expected |
|---|---|---|
| Config valid | `docker compose -f deploy/compose/compose.yaml --env-file deploy/compose/.env.test --profile '*' config -q` | exit 0 |
| Env files complete (PLT-014 AC2) | the loop below | `env files complete` |
| Certs idempotent | `bash deploy/compose/scripts/make-certs.sh && bash deploy/compose/scripts/make-certs.sh`, `sha256sum deploy/compose/certs/*.pem` before and after | second run prints `<file> exists, skipping` for each file; checksums unchanged |
| Stores healthy (OPS-001) | `task stack:stores` | postgres, clickhouse, azurite healthy; blob-init exited 0 |
| Blob containers (PLT-021 AC1) | `$C run --rm blob-init az storage container list --connection-string "$BLOB_CONNECTION_STRING" --query '[].name' -o tsv` (with the env file sourced) | `backups`, `cache`, `cas`, `downloads`, `raw` (sorted) |
| Images build (OPS-002, CMP-007) | `$C build migrate api worker`, then `docker run --rm --entrypoint git-ai gitai-worker --version` | build succeeds; prints `1.7.7` |
| Node and user (TS9) | `docker run --rm --entrypoint sh gitai-api -c 'node --version; id -u; echo $GITAI_BIN; echo $NODE_USE_ENV_PROXY'` | `v22.x`, `10001`, `/usr/local/bin/git-ai`, `1` |
| Native addon loads (CMP-007) | `docker run --rm -w /app/server/packages/api --entrypoint node gitai-worker --input-type=module -e "import('@gitai/compat').then(m=>console.log(m.METRICS_API_VERSION))"` (workspace packages resolve from a package directory, not from `/app`) | prints `1` |
| No dev dependencies | `docker run --rm --entrypoint sh gitai-api -c 'cd node_modules/.bin 2>/dev/null; ls tsc vitest eslint 2>&1'` | three `No such file or directory` lines (no TypeScript, vitest or eslint) |
| Entrypoint works non-root | `docker run --rm -v "$PWD/deploy/compose/certs:/certs:ro" --entrypoint /usr/local/bin/entrypoint.sh gitai-api sh -c 'echo $SSL_CERT_FILE; echo $NODE_EXTRA_CA_CERTS'` | `/tmp/gitai-ca-bundle.crt` and `/certs/rootCA.pem`, exit 0 |
| TLS works (NFR-012) | `curl --cacert deploy/compose/certs/rootCA.pem -s -o /dev/null -w '%{http_code}' https://gitai.localtest.me/healthz` | `502` until T08, then `200` |
| No plain HTTP (NFR-012) | `curl -s -o /dev/null -w '%{http_code}' http://gitai.localtest.me/healthz` | connection refused (curl exit code 7) |
| OTLP route (OTL-001) | `curl --cacert deploy/compose/certs/rootCA.pem -s -o /dev/null -w '%{http_code}' -X POST https://gitai.localtest.me/v1/otlp/v1/metrics` | proxy mode: `502` until T08, `501` until T19, then `401`; oidc or shared mode: `502` until T18 |
| Host ports (G44) | `curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:8025/api/v1/info` with the app profile up; `nc -z 127.0.0.1 15432; echo $?` without the cube profile | `200`; the connection is accepted and closed at once, with no data (the target is missing) |
| No `latest` tags (OPS-002) | `grep -n ':latest' deploy/compose/compose.yaml server/Dockerfile` | no output |
| Egress denied (OPS-020) | from an app container: `curl -sS https://api.github.com` | `CONNECT tunnel failed, response 403`, and a `TCP_DENIED` line in the proxy log |
| WAF blocks an attack probe (OPS-022) | with `--profile waf` up: `curl --cacert deploy/compose/certs/rootCA.pem -s -o /dev/null -w '%{http_code}' 'https://localhost:8443/login?q=<script>alert(1)</script>'` | `403` (the same URL without `q=` gives `502` until the web app exists) |

If `gitai.localtest.me` does not resolve on your network, add `--resolve gitai.localtest.me:443:127.0.0.1` to the curl commands.

Env-file completeness (every name in both files; `MOCK_OIDC_ISSUER` is test-only):
```sh
fail=0
for n in APP_ENV PUBLIC_BASE_URL ORG_ID ORG_NAME PLATFORM_DATA_ACCESS ENTRA_PLATFORM_SUPERUSER_GROUP_ID \
  ENTRA_PLATFORM_OPERATOR_GROUP_ID ENTRA_PLATFORM_ANALYST_GROUP_ID PLATFORM_SUPERUSER_EMAILS SMTP_URL EMAIL_FROM \
  SECRETS_ENCRYPTION_KEY SECRETS_ENCRYPTION_KEY_PREVIOUS LOG_LEVEL DATABASE_URL MIGRATE_DATABASE_URL CLICKHOUSE_URL \
  CLICKHOUSE_USER CLICKHOUSE_PASSWORD CLICKHOUSE_DB CLICKHOUSE_TCP_ENDPOINT CLICKHOUSE_PG_HOST CLICKHOUSE_PG_USER \
  CLICKHOUSE_PG_PASSWORD CLICKHOUSE_COLLECTOR_PASSWORD CLICKHOUSE_WORKER_PASSWORD CLICKHOUSE_API_PASSWORD BLOB_CONNECTION_STRING BLOB_CONTAINER_RAW BLOB_CONTAINER_CAS BLOB_CONTAINER_BACKUPS \
  BLOB_CONTAINER_CACHE BLOB_CONTAINER_DOWNLOADS ENTRA_TENANT_ID ENTRA_CLIENT_ID ENTRA_CLIENT_SECRET ENTRA_ADMIN_GROUP_ID \
  ENTRA_MANAGER_GROUP_ID ENTRA_TEAM_GROUP_PREFIX ENTRA_CLAUDE_LICENCE_GROUP_ID ENTRA_AUTHORITY_URL GRAPH_API_URL DEV_AUTH \
  NEXT_PUBLIC_DEV_AUTH OAUTH_TOKEN_SIGNING_SECRET GITHUB_APP_ID GITHUB_APP_PRIVATE_KEY_PATH GITHUB_WEBHOOK_SECRET \
  GITHUB_API_URL GITHUB_GRAPHQL_URL GITHUB_OAUTH_BASE_URL GITHUB_GIT_URL_TEMPLATE GITHUB_ORG_LOGIN GITHUB_ENTERPRISE_SLUG \
  GITHUB_OAUTH_CLIENT_ID GITHUB_OAUTH_CLIENT_SECRET GITHUB_SAML_TOKEN CUBE_URL CUBE_API_SECRET CUBEJS_DB_TYPE \
  CUBEJS_DB_HOST CUBEJS_DB_PORT CUBEJS_DB_NAME CUBEJS_DB_USER CUBEJS_DB_PASS CUBEJS_API_SECRET CUBEJS_DEV_MODE \
  CUBEJS_SCHEMA_PATH OTEL_AUTHENTICATOR OTEL_PROXY_TOKEN OTEL_COLLECTOR_URL OTEL_SHARED_TOKEN OTEL_JWT_PRIVATE_KEY_PATH \
  OTEL_TOKEN_TTL_SECONDS MIRROR_ROOT GITAI_BIN GITAI_SERVICE_API_KEY GITAI_PINNED_VERSION WORKER_CONCURRENCY \
  GITAI_ENV_FILE EGRESS_PROFILE; do
  for f in deploy/compose/.env.test deploy/compose/.env.example; do
    grep -q "^$n=" "$f" || { echo "MISSING $n in $f"; fail=1; }
  done
done
grep -q "^MOCK_OIDC_ISSUER=" deploy/compose/.env.test || { echo "MISSING MOCK_OIDC_ISSUER"; fail=1; }
[ $fail = 0 ] && echo "env files complete"
```

## WAF profile
`docker compose ... --profile waf up -d waf` puts the OWASP CRS (paranoia 1) in front of Caddy on 8443.
`task test:e2e:waf` runs the e2e tests through it (`E2E_BASE_URL=https://waf:8443`; T09 must honour it). If your `certs/` predate the `waf` SAN, delete `gitai.localtest.me*.pem` and rerun `task certs`. Rule exclusions go in `waf/` and in T42's WAF policy.

## macOS
The checks must pass on Linux (CI) for T02 to merge. The I1 integrator runs them on macOS (Docker Desktop or OrbStack) and records the output in `docs/integration/I1-report.md` (09 G44 item 1).

# Local Kubernetes profile (T49)

The real Helm chart (`deploy/helm/gitai`, T42) on a local kind cluster, without Azure (09 section 10 G38 item 6, D66).
Chart, routing, NetworkPolicy and secret-mount mistakes show up here before staging.

**Status:** written on a machine without `kind`. `task kind:up`, `kind:smoke` and `kind:down` have not run end to end;
`docs/handoffs/T49.md` lists what is verified (rendering, secrets, pins, script syntax) and what is not.

## Prerequisites
- Docker with at least 8 GB of memory (the cluster, ClickHouse and the compose stores together need about 6 GB).
- `kind` 0.25.0, `helm` 3.16.3, `kubectl`, `openssl`, `uv`, go-task. Versions are pinned in `versions.env`; the scripts warn
  when the installed ones differ. Nothing here installs a tool: ask the owner (AGENTS.md section 3).
- `task certs` once (the CA, the OTel JWT key). Host port 443 and 5001 must be free (stop `task stack:up` first).
- Set `STACK_ID` (for example `kind`) to keep the compose stores in an isolated project, as for the other stacks.

## Commands
```sh
task kind:up      # compose stores and mocks, registry, cluster, Calico, Envoy Gateway, images, Secrets, chart (two steps)
task kind:smoke   # uv run --group e2e pytest tests/kind -q
task kind:down    # delete the cluster and the registry, stop the compose services
```
`kind:up` is idempotent: a re-run reuses the cluster and upgrades the release. The first install runs the chart with
`--set migrate.enabled=false`, waits for ClickHouse, then upgrades so the pre-upgrade hook runs the migrate Job (G50 item 3).

## What is where
| File | Purpose |
|---|---|
| `versions.env` | pinned tool and image versions |
| `cluster.yaml` | kind cluster: default CNI off, pod and service subnets, host 443 to NodePort 30443 |
| `values-kind.yaml` | values layered on `values-local.yaml`: public host `gitai.kind.localtest.me`, the pod network as the ingress source, mock URLs |
| `envoy-gatewayclass.yaml` | GatewayClass `envoy`, with Envoy's Service as a NodePort |
| `networkpolicy-kind.yaml` | lets pods reach the compose network and the operator reach the API server |
| `calico-deny-internet.yaml` | Calico policy: nothing in namespace `gitai` leaves the private ranges |
| `scripts/up.sh`, `down.sh` | the targets |
| `scripts/secrets.sh` | Secrets `gitai-secrets`, `gitai-migrate-secrets`, `gitai-clickhouse-users`, `gitai-tls` from `deploy/compose/.env.test` (`secrets.sh render` prints them without a cluster) |
| `scripts/entra-tls.sh` | a Caddy TLS front on `mock-entra:8443` (certificate from the compose CA), run in mock-entra's network namespace; the issuer is `https://mock-entra:8443/<tenant>/v2.0` |
| `scripts/endpoints.sh` | Services and Endpoints so pods resolve `postgres`, `azurite`, `mailpit`, `mock-github`, `mock-entra`, `egress-proxy` |
| `scripts/load-images.sh` | builds `gitai-server`, `gitai-web`, `gitai-otel` and `gitai-cube` (the last two from `deploy/images`), mirrors ClickHouse and the operator into `localhost:5001` |

## How the pieces connect
- Postgres, Azurite, Mailpit, mock-github, mock-entra and Squid run from `deploy/compose/compose.yaml` (project `gitai`, or `gitai-$STACK_ID`).
  The kind node joins the project's `gitai-internal` network, and `endpoints.sh` gives each container an in-cluster Service of the same name.
- ClickHouse comes from the chart (operator and `ClickHouseInstallation`), not from compose.
- Secrets are plain Kubernetes Secrets (no Key Vault). The ClickHouse users' passwords (`gitai_admin`, `gitai`, `gitai_worker`,
  `gitai_collector`, `cube_ro`) are the fake values of `.env.test` and are the same in all three Secrets; `gitai_backup`'s fake password is only in `gitai-clickhouse-users`.
- Egress: the chart's default-deny policies apply, `networkpolicy-kind.yaml` adds the compose network, and
  `calico-deny-internet.yaml` drops any traffic to a public address (the chart allows api and worker to `0.0.0.0/0:443`).
- Sign-in (T49-q1): the chart runs `APP_ENV=prod`, where the OIDC client needs an https issuer. `entra-tls.sh` puts a TLS front on the compose mock-entra (`https://mock-entra:8443`), `values-kind.yaml` points `ENTRA_AUTHORITY_URL` at it and mounts the compose CA through the chart's `extraCaCerts`; the host-side test reaches the front through the forwarder `kind-fwd-<project>` on `127.0.0.1:18443` (`KIND_MOCK_ENTRA_PORT`).
- Images go to the registry `localhost:5001` (container `kind-registry`, on the kind network); containerd on the node maps
  `localhost:5001` to it through `hosts.toml`.

## Troubleshooting
- `kind:up` stops at "Calico": the `v3.projectcalico.org` API service needs a few minutes on a cold machine; re-run.
- Pods stay `Pending` or `ImagePullBackOff`: `docker exec gitai-control-plane cat /etc/containerd/certs.d/localhost:5001/hosts.toml`, and `curl localhost:5001/v2/_catalog`.
- ClickHouse stays in `CreateContainerConfigError`: Secret `gitai-clickhouse-users` is missing a key; `secrets.sh render | grep -c name:`.
- Worker crash loops with permission errors on a read-only file system: the chart gives it `emptyDir`s at `/var/lib/gitai/sandboxes`, `/home/gitai` and `/tmp`; the root file system is read-only on purpose.
- Sign-in fails with `only requests to HTTPS are allowed`: the api must discover an https issuer. `kind:up` starts a Caddy TLS front for mock-entra (`kind-entra-tls-<project>`, port 8443) and the chart trusts its CA through `extraCaCerts` (ConfigMap `gitai-extra-ca`); `docker logs kind-entra-tls-gitai-<STACK_ID>`.
- `kind:smoke` cannot connect: host port 443 is mapped to the node only while the cluster exists (`docker ps`), and Envoy's Service must be a NodePort 30443 (`kubectl -n envoy-gateway-system get svc`).
- Out of memory: raise Docker's memory limit to 8 GB or more.

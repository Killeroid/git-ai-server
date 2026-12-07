# T49 — Local Kubernetes profile (kind, Envoy Gateway, Calico)

> Incorporates 09 §10 amendments: A4, A6, G32, G38, G50, G51, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M8 |
| Wave | 9 |
| Size | M |
| Depends on | T02, T09, T42 |
| Blocks | I6 |
| Implements | OPS-021 |
| Branch | `task/T49-local-kubernetes` |

**Goal:** deploy the real Helm chart to a local Kubernetes cluster without Azure, so chart, routing, NetworkPolicy and secret-mount mistakes are caught before staging (D66).

**Done when:** every box in "Definition of done" is ticked; in short: `task kind:up && task kind:smoke && task kind:down` passes on a clean machine with Docker, and `uv run --group e2e pytest tests/kind -q` passes against the cluster.

## Read first
- SPECS.md §23 (OPS-020, OPS-021); 09 §1 (versions), §10 G32, G38; 02 D66.
- T42 in full (chart, values, NetworkPolicies, HTTPRoutes) and T02 (compose mocks and stores).

## Context
- Versions (09 §10 G38 item 11): kind 0.25.0 with `kindest/node:v1.31.2`, Calico 3.29.0, Envoy Gateway 1.2.1, Helm 3.16.3, `registry:2.8.3`. Pin them in `deploy/kind/versions.env`.
- The cluster runs the app (api, worker, web, cube, otel-collector, ClickHouse) from the Helm chart with `values-local.yaml` (T42). Postgres, Azurite, Mailpit, `mock-github` and `mock-entra` run from the compose files on a Docker network the kind node joins, so the mocks are the same as in the compose tests.
- Secrets are plain Kubernetes Secrets created from `deploy/compose/.env.test` by `deploy/kind/scripts/secrets.sh`; no Key Vault, no workload identity.
- Egress: Calico NetworkPolicies from the chart, plus a default-deny egress policy for the namespace except to the compose network and DNS, so no pod reaches the internet.

## You own
- `deploy/kind/**` (`cluster.yaml`, `versions.env`, `scripts/up.sh`, `scripts/down.sh`, `scripts/secrets.sh`, `scripts/load-images.sh`, `README.md`)
- `tests/kind/` (`test_kind_smoke.py`, `conftest.py` for this folder only)
- Taskfile targets `kind:up`, `kind:smoke`, `kind:down` (registration lines, 09 §10 A4)
- `.github/workflows/kind-smoke.yml` (manual and nightly; not required on pull requests)

## Interfaces you provide
- `task kind:up`: create the cluster with Calico (default CNI disabled), start the local registry on `localhost:5001`, build and push the images, install Envoy Gateway and a `GatewayClass` named `envoy`, start the compose stores and mocks, create the Secrets (`gitai-secrets`, and `gitai-migrate-secrets` holding every secret plus `MIGRATE_DATABASE_URL` and the `gitai_admin` ClickHouse password, 09 §10 G50 item 1, and `gitai-clickhouse-users` holding the four ClickHouse user passwords `clickhouse-admin-password`, `clickhouse-password`, `clickhouse-worker-password` and `clickhouse-cube-password`, which the `ClickHouseInstallation` reads, 09 §10 G51 item 5), then install in the two steps of 09 §10 G50 item 3, because the migrate hook can't reach ClickHouse before the chart has created it: on a new cluster `helm upgrade --install gitai deploy/helm/gitai -f deploy/helm/gitai/values-local.yaml --set migrate.enabled=false`, wait for ClickHouse, then the same command without the flag, whose pre-upgrade hook runs the migrate Job; then wait for readiness. On an existing release only the second command runs.
- `task kind:smoke`: `uv run --group e2e pytest tests/kind -q` against `https://gitai.kind.localtest.me` (Envoy Gateway's address, mkcert CA from T02).
- `task kind:down`: delete the cluster and the registry and stop the compose services it started.

## Steps
1. Write `tests/kind/test_kind_smoke.py` first: device-flow login with the pinned CLI, a note upload and read, a metrics upload, an OTLP post through the proxy, a signed webhook, the org overview page (200), `test_worker_cannot_reach_internet` (`kubectl exec` curl to `https://example.com` fails), `test_web_cannot_reach_clickhouse` (NetworkPolicy), `test_routes_match_chart` (the HTTPRoutes served by Envoy Gateway are the ones the chart rendered).
2. Write the scripts and cluster config.
3. Write the README (prerequisites: Docker with at least 8 GB memory; troubleshooting).
4. Run the Definition of done.

## Rules and edge cases
- No Azure credentials, no real GitHub, Entra or Anthropic access (09 §10 G38 item 1).
- `kind:up` is idempotent: re-running it reuses the cluster and upgrades the release.
- Never change the chart to make the local profile work; if a value is missing, report it for T42.

## Tests to write
| Test | Command | Expected |
|---|---|---|
| `test_kind_smoke` cases (OPS-021) | `task kind:smoke` | all pass |
| `test_worker_cannot_reach_internet` (OPS-021) | same | refused |
| `test_web_cannot_reach_clickhouse` (OPS-021) | same | refused by NetworkPolicy |

## Definition of done
- [ ] `task kind:up && task kind:smoke && task kind:down` passes on a clean machine with Docker; record the real output in the PR's Evidence block (run on a committed tree, never retyped).
- [ ] The `kind-smoke` workflow passes once (manual run).
- [ ] 09 §9 checks that apply pass; hand-off notes filled in; PR description lists OPS-021 and the PR's Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
- Azure resources (T42, T46). Load tests (T44).

## Hand-off notes
- List any chart value the local profile needed that T42 didn't provide.

#!/usr/bin/env bash
# task kind:up: the local Kubernetes profile (T49; 09 section 10 G38 item 6, G50 item 3).
# Idempotent: a re-run reuses the cluster, the registry and the release, and upgrades the release.
# UNVERIFIED end to end: written on a machine without kind. Run it, and report what breaks (docs/handoffs/T49.md).
# Env: STACK_ID (isolated compose project, as for task stack:*), KIND_NAMESPACE (default gitai).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
cd "$root"
# shellcheck disable=SC1091
. "$here/../versions.env"

cluster=gitai
context="kind-$cluster"
ns="${KIND_NAMESPACE:-gitai}"
project="gitai${STACK_ID:+-$STACK_ID}"
net="${project}_gitai-internal"
tag="kind-$(git rev-parse --short=12 HEAD)"
kube() { kubectl --context "$context" "$@"; }

say() { printf '== %s\n' "$*"; }
die() {
  echo "kind:up: $*" >&2
  exit 1
}

# ---- tools: check, never install (AGENTS.md section 3) -----------------------------------------------------------
for tool in docker kind helm kubectl openssl; do
  command -v "$tool" >/dev/null 2>&1 || die "$tool is not installed. Ask the owner to install it (kind $KIND_VERSION, helm $HELM_VERSION: deploy/kind/README.md)."
done
[ -f deploy/compose/certs/rootCA.pem ] || die "deploy/compose/certs is missing: run task certs"
case "$(kind version)" in *"v$KIND_VERSION"*) ;; *) echo "warning: kind is not v$KIND_VERSION: $(kind version)" >&2 ;; esac
case "$(helm version --short)" in "v$HELM_VERSION"*) ;; *) echo "warning: helm is not v$HELM_VERSION: $(helm version --short)" >&2 ;; esac

# ---- compose stores and mocks (the same services as the compose tests) -------------------------------------------
say "compose stores and mocks (project $project)"
compose="$(sh deploy/compose/scripts/stack.sh compose)"
# shellcheck disable=SC2086
$compose --env-file deploy/compose/.env.test --profile stores --profile app --profile test \
  up -d --build --wait postgres azurite mailpit egress-proxy mock-github mock-entra
# shellcheck disable=SC2086
$compose --env-file deploy/compose/.env.test --profile stores up -d blob-init
# shellcheck disable=SC2086
cid="$($compose --env-file deploy/compose/.env.test --profile stores ps -aq blob-init)"
[ "$(docker wait "$cid")" = 0 ] || die "blob-init failed"

# ---- mock-entra over https and host-side access to it (T49-q1, T42F1 item 2) ----------------------------------------
# The pods need an https issuer (APP_ENV=prod): a TLS front on mock-entra:8443 (entra-tls.sh). The sign-in redirect of the
# smoke test goes through a socat forwarder on 127.0.0.1:${KIND_MOCK_ENTRA_PORT:-18443} to that port.
say "TLS front for mock-entra and forwarder on 127.0.0.1:${KIND_MOCK_ENTRA_PORT:-18443}"
bash deploy/kind/scripts/entra-tls.sh "$project"
fwd="kind-fwd-$project"
docker rm -f "$fwd" >/dev/null 2>&1 || true
docker run -d --restart=unless-stopped --name "$fwd" --network "${project}_default" \
  -p "127.0.0.1:${KIND_MOCK_ENTRA_PORT:-18443}:8443" --entrypoint socat "$SOCAT_IMAGE" \
  TCP-LISTEN:8443,fork,reuseaddr TCP:mock-entra:8443
docker network connect "$net" "$fwd"

# ---- registry and cluster ----------------------------------------------------------------------------------------
say "registry localhost:5001"
if [ -z "$(docker ps -aq --filter name='^kind-registry$')" ]; then
  docker run -d --restart=always -p 127.0.0.1:5001:5000 --network bridge --name kind-registry "$REGISTRY_IMAGE"
else
  docker start kind-registry >/dev/null
fi

if kind get clusters | grep -qx "$cluster"; then
  say "cluster $cluster exists, reusing it"
else
  say "cluster $cluster (kind $KIND_VERSION, $KIND_NODE_IMAGE)"
  # KIND_HTTPS_PORT moves the host port of the gateway when 443 is taken (default 443)
  config="$(mktemp)"
  sed "s/hostPort: 443,/hostPort: ${KIND_HTTPS_PORT:-443},/" deploy/kind/cluster.yaml >"$config"
  kind create cluster --name "$cluster" --image "$KIND_NODE_IMAGE" --config "$config"
  rm -f "$config"
fi
docker network inspect kind -f '{{range .Containers}}{{.Name}} {{end}}' | grep -qw kind-registry ||
  docker network connect kind kind-registry
for node in $(kind get nodes --name "$cluster"); do
  docker exec "$node" mkdir -p /etc/containerd/certs.d/localhost:5001
  printf '[host."http://kind-registry:5000"]\n' | docker exec -i "$node" tee /etc/containerd/certs.d/localhost:5001/hosts.toml >/dev/null
  docker network inspect "$net" -f '{{range .Containers}}{{.Name}} {{end}}' | grep -qw "$node" ||
    docker network connect "$net" "$node"
done
compose_cidr="$(docker network inspect "$net" -f '{{(index .IPAM.Config 0).Subnet}}')"
kind_cidr="$(docker network inspect kind -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' | tr ' ' '\n' | grep -v ':' | head -1)"
[ -n "$compose_cidr" ] && [ -n "$kind_cidr" ] || die "could not read the Docker subnets"

# ---- Calico (NetworkPolicy enforcement) ---------------------------------------------------------------------------
say "Calico $CALICO_VERSION"
calico="https://raw.githubusercontent.com/projectcalico/calico/v$CALICO_VERSION/manifests"
kube apply --server-side --force-conflicts -f "$calico/tigera-operator.yaml"
curl -fsSL "$calico/custom-resources.yaml" | sed 's#192.168.0.0/16#10.244.0.0/16#' | kube apply -f -
# the operator creates the API service some time after the Installation, and `kubectl wait` fails on a missing object
for _ in $(seq 1 120); do
  kube get apiservice v3.projectcalico.org >/dev/null 2>&1 && break
  sleep 5
done
kube wait --for=condition=Available apiservice/v3.projectcalico.org --timeout=600s
kube wait --for=condition=Ready nodes --all --timeout=600s

# ---- Envoy Gateway (Gateway API implementation behind the chart's HTTPRoutes) -------------------------------------
say "Envoy Gateway $ENVOY_GATEWAY_VERSION"
helm upgrade --install eg oci://docker.io/envoyproxy/gateway-helm --version "v$ENVOY_GATEWAY_VERSION" \
  --kube-context "$context" -n envoy-gateway-system --create-namespace --wait
kube apply -f deploy/kind/envoy-gatewayclass.yaml

# ---- images ----------------------------------------------------------------------------------------------------
say "images, tag $tag"
bash deploy/kind/scripts/load-images.sh "$tag"

# ---- namespace, policies, Secrets, compose names -----------------------------------------------------------------
say "namespace $ns: Secrets, compose services, network policies"
kube create namespace "$ns" --dry-run=client -o yaml | kube apply -f -
KIND_NAMESPACE="$ns" bash deploy/kind/scripts/secrets.sh apply
bash deploy/kind/scripts/endpoints.sh "$project" | kube apply -n "$ns" -f -
sed -e "s#__COMPOSE_CIDR__#$compose_cidr#" -e "s#__KIND_CIDR__#$kind_cidr#" deploy/kind/networkpolicy-kind.yaml | kube apply -n "$ns" -f -
kube apply -f deploy/kind/calico-deny-internet.yaml

# ---- the chart: two steps on a new cluster (09 section 10 G50 item 3) -----------------------------------------------
say "helm release gitai"
helm repo add altinity https://helm.altinity.com --force-update >/dev/null
helm dependency build deploy/helm/gitai
release=(deploy/helm/gitai --kube-context "$context" -n "$ns"
  -f deploy/helm/gitai/values-local.yaml -f deploy/kind/values-kind.yaml
  --set "image.tag=$tag" --set "network.privateEndpointsCidr=$compose_cidr" --timeout 15m)
if ! helm status gitai --kube-context "$context" -n "$ns" >/dev/null 2>&1; then
  say "first install: without the migrate Job, then wait for ClickHouse"
  helm upgrade --install gitai "${release[@]}" --set migrate.enabled=false
  for _ in $(seq 1 120); do
    [ "$(kube -n "$ns" get chi gitai -o jsonpath='{.status.status}' 2>/dev/null || true)" = Completed ] && break
    sleep 5
  done
  kube -n "$ns" wait --for=condition=Ready pod -l clickhouse.altinity.com/chi=gitai --timeout=600s
fi
say "upgrade: the pre-upgrade hook runs the migrate Job, then wait for readiness"
# No `helm --wait`: it also waits for Cube, which never becomes ready on kind (chart gap, docs/handoffs/T49.md:
# production mode wants Cube Store, and the retagged upstream image has no model). The rest is waited for by name.
helm upgrade --install gitai "${release[@]}"
for workload in deploy/api deploy/web deploy/otel-collector statefulset/worker; do
  kube -n "$ns" rollout status "$workload" --timeout=600s
done

say "ready: https://gitai.kind.localtest.me (task kind:smoke)"

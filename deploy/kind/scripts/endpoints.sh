#!/usr/bin/env bash
# Prints Services and Endpoints that give the compose containers their compose names inside the cluster (T49).
# Pods then reach `postgres`, `azurite`, `mailpit`, `mock-github`, `mock-entra` and `egress-proxy` by the names that
# deploy/compose/.env.test uses. The kind node must already be connected to the compose network (up.sh does it).
# Usage: endpoints.sh <compose project name>      Output: YAML for `kubectl apply -f -`.
set -euo pipefail

project="${1:?compose project name, for example gitai or gitai-t49}"
network="${project}_gitai-internal"

# service:port,port
services=(
  "postgres:5432"
  "azurite:10000"
  "mailpit:1025,8025"
  "mock-github:8080"
  "mock-entra:8080,8443"
  "egress-proxy:3128"
)

for entry in "${services[@]}"; do
  name="${entry%%:*}"
  ports="${entry#*:}"
  cid="$(docker ps -q --filter "label=com.docker.compose.project=$project" --filter "label=com.docker.compose.service=$name")"
  [ -n "$cid" ] || {
    echo "endpoints.sh: compose service $name of project $project is not running" >&2
    exit 1
  }
  ip="$(docker inspect -f "{{(index .NetworkSettings.Networks \"$network\").IPAddress}}" "$cid")"
  [ -n "$ip" ] || {
    echo "endpoints.sh: $name has no address on $network" >&2
    exit 1
  }
  svc_ports=""
  ep_ports=""
  for port in ${ports//,/ }; do
    svc_ports="$svc_ports
    - { name: p$port, port: $port, protocol: TCP }"
    ep_ports="$ep_ports
      - { name: p$port, port: $port, protocol: TCP }"
  done
  cat <<YAML
---
apiVersion: v1
kind: Service
metadata:
  name: $name
spec:
  ports:$svc_ports
---
apiVersion: v1
kind: Endpoints
metadata:
  name: $name
subsets:
  - addresses:
      - ip: $ip
    ports:$ep_ports
YAML
done

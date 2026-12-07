#!/usr/bin/env bash
# Kubernetes Secrets for the local profile, made from the fake values in deploy/compose/.env.test (T49; no Key Vault).
#   secrets.sh render   print gitai-secrets, gitai-migrate-secrets and gitai-clickhouse-users as YAML (needs no cluster)
#   secrets.sh tls      print Secret gitai-tls: a certificate for gitai.kind.localtest.me signed by the compose CA
#   secrets.sh extra-ca print ConfigMap gitai-extra-ca (the compose CA, for the chart's extraCaCerts)
#   secrets.sh leaf H C K   write a certificate for host H, signed by the compose CA, to files C (certificate) and K (key)
#   secrets.sh apply    render, extra-ca and tls, applied to namespace $KIND_NAMESPACE (default gitai) of the current context
# Keys are the ones deploy/helm/README.md lists for the local profile (09 section 10 G50, G51, TS27).
# Needs `task certs` first (the OTel JWT key and the CA live in deploy/compose/certs).
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
root="$(cd "$here/../../.." && pwd)"
ns="${KIND_NAMESPACE:-gitai}"
env_file="${ENV_FILE:-$root/deploy/compose/.env.test}"
certs="$root/deploy/compose/certs"
host="gitai.kind.localtest.me"

die() {
  echo "secrets.sh: $*" >&2
  exit 1
}

load_env() {
  [ -f "$env_file" ] || die "$env_file not found"
  set -a
  # shellcheck disable=SC1090
  . "$env_file"
  set +a
}

tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
umask 077

# name key=value... or key=@file: one temp file per value, so no secret appears in a process list
secret() {
  local name="$1"
  shift
  local args=() pair key value i=0
  for pair in "$@"; do
    key="${pair%%=*}"
    value="${pair#*=}"
    i=$((i + 1))
    if [ "${value#@}" != "$value" ]; then
      [ -f "${value#@}" ] || die "missing file ${value#@} (run task certs)"
      args+=("--from-file=$key=${value#@}")
    else
      [ -n "$value" ] || die "$key is empty in $env_file"
      printf '%s' "$value" >"$tmp/$i"
      args+=("--from-file=$key=$tmp/$i")
    fi
  done
  kubectl create secret generic "$name" -n "$ns" "${args[@]}" --dry-run=client -o yaml
  echo '---'
}

render() {
  load_env
  local app_key="$root/tests/fixtures/github/test-app-key.pem"
  local jwt_key="$certs/otel-jwt.pem"
  local common=(
    "database-url=$DATABASE_URL"
    "clickhouse-pg-password=$CLICKHOUSE_PG_PASSWORD"
    "github-webhook-secret=$GITHUB_WEBHOOK_SECRET"
    "github-oauth-client-secret=$GITHUB_OAUTH_CLIENT_SECRET"
    "github-saml-token=$GITHUB_SAML_TOKEN"
    "cube-api-secret=$CUBE_API_SECRET"
    "oauth-token-signing-secret=$OAUTH_TOKEN_SIGNING_SECRET"
    "gitai-service-api-key=$GITAI_SERVICE_API_KEY"
    "smtp-url=$SMTP_URL"
    "secrets-encryption-key=$SECRETS_ENCRYPTION_KEY"
    "otel-proxy-token=$OTEL_PROXY_TOKEN"
    "entra-client-secret=$ENTRA_CLIENT_SECRET"
    "clickhouse-password=$CLICKHOUSE_API_PASSWORD"
    "clickhouse-worker-password=$CLICKHOUSE_WORKER_PASSWORD"
    "clickhouse-cube-password=$CUBEJS_DB_PASS"
    "clickhouse-collector-password=$CLICKHOUSE_COLLECTOR_PASSWORD"
    "blob-connection-string=$BLOB_CONNECTION_STRING"
    "github-app-private-key=@$app_key"
    "otel-jwt-private-key=@$jwt_key"
  )
  secret gitai-secrets "${common[@]}"
  # the migrate Job reads every secret plus the migrate login and the ClickHouse admin password (G50 item 1)
  secret gitai-migrate-secrets "${common[@]}" \
    "migrate-database-url=$MIGRATE_DATABASE_URL" \
    "clickhouse-admin-password=$CLICKHOUSE_PASSWORD"
  # read by the ClickHouseInstallation (G51); the same five passwords as above, plus the backup user's (T43-q1; fake value, only here)
  secret gitai-clickhouse-users \
    "clickhouse-admin-password=$CLICKHOUSE_PASSWORD" \
    "clickhouse-password=$CLICKHOUSE_API_PASSWORD" \
    "clickhouse-worker-password=$CLICKHOUSE_WORKER_PASSWORD" \
    "clickhouse-collector-password=$CLICKHOUSE_COLLECTOR_PASSWORD" \
    "clickhouse-cube-password=$CUBEJS_DB_PASS" \
    "clickhouse-backup-password=${CLICKHOUSE_BACKUP_PASSWORD:-gitai_backup}"
}

# issue <host> <cert file> <key file>: a leaf certificate for one name, signed by the compose CA
issue() {
  local name="$1" crt="$2" key="$3"
  local ca="$certs/rootCA.pem" ca_key="$certs/rootCA-key.pem"
  [ -f "$ca" ] || die "$ca not found (run task certs)"
  if command -v mkcert >/dev/null 2>&1; then
    mkcert -cert-file "$crt" -key-file "$key" "$name" >/dev/null 2>&1
  else
    [ -f "$ca_key" ] || die "$ca_key not found: install mkcert or run task certs without it"
    cat >"$tmp/ext.cnf" <<EXT
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:$name
EXT
    openssl genrsa -out "$key" 2048 2>/dev/null
    openssl req -new -key "$key" -subj "/O=git-ai Teams dev/CN=$name" -out "$tmp/leaf.csr"
    openssl x509 -req -in "$tmp/leaf.csr" -CA "$ca" -CAkey "$ca_key" -CAcreateserial -CAserial "$tmp/ca.srl" \
      -days 825 -sha256 -extfile "$tmp/ext.cnf" -out "$crt" 2>/dev/null
  fi
}

tls() {
  issue "$host" "$tmp/tls.crt" "$tmp/tls.key"
  kubectl create secret tls gitai-tls -n "$ns" --cert="$tmp/tls.crt" --key="$tmp/tls.key" --dry-run=client -o yaml
}

# the CA the api and worker trust through extraCaCerts (a public certificate): ConfigMap gitai-extra-ca, key ca.crt
extra_ca() {
  local ca="$certs/rootCA.pem"
  [ -f "$ca" ] || die "$ca not found (run task certs)"
  kubectl create configmap gitai-extra-ca -n "$ns" --from-file=ca.crt="$ca" --dry-run=client -o yaml
}

case "${1:-}" in
render) render ;;
tls) tls ;;
extra-ca) extra_ca ;;
leaf) issue "${2:?host}" "${3:?cert file}" "${4:?key file}" ;;
apply)
  ctx="${KIND_CONTEXT:-kind-gitai}"
  render | kubectl --context "$ctx" apply -n "$ns" -f -
  extra_ca | kubectl --context "$ctx" apply -n "$ns" -f -
  # a new certificate on every run makes Envoy reload its listener; keep the one that exists
  if kubectl --context "$ctx" -n "$ns" get secret gitai-tls >/dev/null 2>&1; then
    echo "secret gitai-tls exists, keeping it"
  else
    tls | kubectl --context "$ctx" apply -n "$ns" -f -
  fi
  ;;
*) die "usage: secrets.sh render|tls|extra-ca|leaf|apply" ;;
esac

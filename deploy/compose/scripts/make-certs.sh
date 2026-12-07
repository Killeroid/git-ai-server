#!/usr/bin/env bash
# Writes the dev/test TLS material into deploy/compose/certs/ (owned by T02; run by `task certs`).
# Idempotent: a file that already exists is left alone and reported as "<file> exists, skipping".
#   rootCA.pem                                  CA certificate that containers must trust
#   gitai.localtest.me.pem / -key.pem           leaf certificate for the proxy (SAN: gitai.localtest.me, localhost, 127.0.0.1, waf;
#                                               "waf" is the in-network name of the optional WAF profile)
#   otel-jwt.pem                                RSA 2048 private key for the OTel token signer (T19)
# Uses mkcert when it is on PATH, otherwise openssl (CI has no mkcert). Dev material only; never commit certs/.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
mkdir -p "$here/../certs"
certs="$(cd "$here/../certs" && pwd)"

host="gitai.localtest.me"
ca="$certs/rootCA.pem"
ca_key="$certs/rootCA-key.pem"
leaf="$certs/$host.pem"
leaf_key="$certs/$host-key.pem"
jwt_key="$certs/otel-jwt.pem"

exists() {
  if [ -e "$1" ]; then
    echo "$1 exists, skipping"
    return 0
  fi
  return 1
}

if command -v mkcert >/dev/null 2>&1; then
  # `mkcert -install` puts the CA in the host trust stores (browser trust); it is optional.
  mkcert -install >/dev/null 2>&1 || echo "mkcert -install failed; browsers will not trust the CA (containers still do)" >&2
  exists "$ca" || cp "$(mkcert -CAROOT)/rootCA.pem" "$ca"
  if ! exists "$leaf" || ! exists "$leaf_key"; then
    mkcert -cert-file "$leaf" -key-file "$leaf_key" "$host" localhost 127.0.0.1 waf
  fi
else
  if ! exists "$ca" || ! exists "$ca_key"; then
    if [ -e "$ca" ] || [ -e "$ca_key" ]; then
      echo "only one of $ca and $ca_key exists; remove both (or run task stack:down and delete $certs) and retry" >&2
      exit 1
    fi
    openssl genrsa -out "$ca_key" 2048 2>/dev/null
    openssl req -x509 -new -nodes -key "$ca_key" -sha256 -days 3650 \
      -subj "/O=git-ai Teams dev/CN=git-ai Teams dev CA" -out "$ca"
  fi
  if ! exists "$leaf" || ! exists "$leaf_key"; then
    [ -e "$ca_key" ] || { echo "$ca_key is missing, cannot sign a new leaf certificate" >&2; exit 1; }
    tmp="$(mktemp -d)"
    trap 'rm -rf "$tmp"' EXIT
    cat >"$tmp/ext.cnf" <<EXT
basicConstraints = CA:FALSE
keyUsage = digitalSignature, keyEncipherment
extendedKeyUsage = serverAuth
subjectAltName = DNS:$host, DNS:localhost, IP:127.0.0.1, DNS:waf
EXT
    openssl genrsa -out "$leaf_key" 2048 2>/dev/null
    openssl req -new -key "$leaf_key" -subj "/O=git-ai Teams dev/CN=$host" -out "$tmp/leaf.csr"
    openssl x509 -req -in "$tmp/leaf.csr" -CA "$ca" -CAkey "$ca_key" -CAcreateserial -CAserial "$tmp/ca.srl" \
      -days 825 -sha256 -extfile "$tmp/ext.cnf" -out "$leaf" 2>/dev/null
  fi
fi

if ! exists "$jwt_key"; then
  openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out "$jwt_key" 2>/dev/null
fi

# Dev keys are mounted read-only into containers that may not run as root.
chmod 644 "$certs"/*.pem

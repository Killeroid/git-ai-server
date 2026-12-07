#!/usr/bin/env bash
# Entrypoint of the server image (owned by T02, 09 section 10.8 TS9, TS12 item 3). Runs as an unprivileged user with a
# read-only root file system except /tmp: trust the dev CA by building a combined bundle under /tmp, then run the command.
set -e

if [ -f /certs/rootCA.pem ]; then
  cat /etc/ssl/certs/ca-certificates.crt /certs/rootCA.pem > /tmp/gitai-ca-bundle.crt
  export SSL_CERT_FILE=/tmp/gitai-ca-bundle.crt NODE_EXTRA_CA_CERTS=/certs/rootCA.pem GIT_SSL_CAINFO=/tmp/gitai-ca-bundle.crt
else
  export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
fi

exec "$@"

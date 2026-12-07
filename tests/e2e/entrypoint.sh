#!/bin/sh
# Trust the mkcert root CA inside the runner (CMP-006), then run the given command.
set -eu
if [ -f /certs/rootCA.pem ]; then
  cp /certs/rootCA.pem /usr/local/share/ca-certificates/gitai-rootCA.crt
  update-ca-certificates >/dev/null 2>&1
fi
export SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt
exec "$@"

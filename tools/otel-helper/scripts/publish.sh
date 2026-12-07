#!/usr/bin/env bash
# Publishes the helper binaries of one version (T19, 09 section 10 G27, OTL-019).
#   tools/otel-helper/scripts/publish.sh <version> <dir>
# Writes <dir>/SHA256SUMS (`<sha256>  <file>` lines for every gitai-otel-helper-* file in <dir>) and uploads those files and
# SHA256SUMS to Blob container `downloads` under `gitai-otel-helper/<version>/` with `az storage blob upload-batch`.
# The api then serves them at {PUBLIC_BASE_URL}/downloads/gitai-otel-helper/<version>/<file> (T20), only files listed in SHA256SUMS.
# The operator runs it after `az login`, with AZURE_STORAGE_ACCOUNT set (or AZURE_STORAGE_CONNECTION_STRING, for Azurite).
# A version is never republished: pick a new one for a changed binary (the api caches answers for 24 h).
set -euo pipefail

if [ $# -ne 2 ]; then
  echo "usage: $0 <version> <dir>" >&2
  exit 2
fi
version="$1"
dir="$2"
case "$version" in
  *[!A-Za-z0-9._-]*|""|.*|*..*) echo "invalid version: $version (letters, digits, dot, dash, underscore)" >&2; exit 2 ;;
esac
[ -d "$dir" ] || { echo "$dir is not a directory" >&2; exit 2; }

cd "$dir"
files=()
for f in gitai-otel-helper-*; do
  [ -f "$f" ] && files+=("$f")
done
[ ${#files[@]} -gt 0 ] || { echo "no gitai-otel-helper-* files in $dir" >&2; exit 2; }

if command -v sha256sum >/dev/null 2>&1; then sums=(sha256sum); else sums=(shasum -a 256); fi
"${sums[@]}" "${files[@]}" >SHA256SUMS

auth=()
if [ -z "${AZURE_STORAGE_CONNECTION_STRING:-}" ]; then
  [ -n "${AZURE_STORAGE_ACCOUNT:-}" ] || { echo "set AZURE_STORAGE_ACCOUNT (or AZURE_STORAGE_CONNECTION_STRING)" >&2; exit 2; }
  auth=(--auth-mode login)
fi

# only the binaries and SHA256SUMS go up, whatever else is in <dir>
stage="$(mktemp -d)"
trap 'rm -rf "$stage"' EXIT
cp "${files[@]}" SHA256SUMS "$stage/"
# never overwrite: refuse when the version already has blobs, and tell upload-batch not to replace any either
existing="$(az storage blob list --container-name downloads --prefix "gitai-otel-helper/$version/" \
  --query "length(@)" --output tsv ${auth[@]+"${auth[@]}"})"
if [ "${existing:-0}" != "0" ]; then
  echo "gitai-otel-helper/$version already has $existing blob(s) in container downloads; pick a new version" >&2
  exit 1
fi
az storage blob upload-batch --source "$stage" --destination downloads \
  --destination-path "gitai-otel-helper/$version" --overwrite false ${auth[@]+"${auth[@]}"}
echo "published gitai-otel-helper/$version (${#files[@]} files) to container downloads" >&2

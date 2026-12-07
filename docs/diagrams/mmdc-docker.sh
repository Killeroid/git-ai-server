#!/bin/bash
# Runs the Mermaid CLI (11.4.0) in Docker, for machines without mmdc or Node.
# Usage: MMDC=docs/diagrams/mmdc-docker.sh uv run docs/diagrams/render.py
# Accepts render.py's arguments (-i in -o out ... -p cfg); uses the image's own Puppeteer config.
set -euo pipefail
W=$(mktemp -d)
chmod 777 "$W"
trap 'rm -rf "$W"' EXIT
args=(); out=""
while [ $# -gt 0 ]; do
  case "$1" in
    -i) cp "$2" "$W/in.mmd"; args+=(-i /data/in.mmd); shift 2;;
    -o) out="$2"; args+=(-o /data/out.png); shift 2;;
    -p) args+=(-p /puppeteer-config.json); shift 2;;
    *) args+=("$1"); shift;;
  esac
done
docker run --rm -v "$W":/data minlag/mermaid-cli:11.4.0 "${args[@]}"
cp "$W/out.png" "$out"

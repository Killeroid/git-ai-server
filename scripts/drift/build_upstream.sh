#!/usr/bin/env bash
# Build upstream git-ai in the same toolchain image the server uses (T44, CMP-011).
# Usage: scripts/drift/build_upstream.sh <upstream_dir>
#   <upstream_dir> is a checkout under the current directory (the repo root). The release binary is built
#   inside rust:1.90-bookworm with OSS_BUILD=1 (as server/Dockerfile does for the pin) so it runs inside the
#   Debian bookworm e2e-runner container. Prints the binary path relative to the repo root on stdout (all
#   build output goes to stderr). Exits non-zero on a build error: a build break is itself drift.
set -euo pipefail

dir="${1:?usage: build_upstream.sh <upstream_dir>}"
dir="${dir%/}"
case "$dir" in
  /* | *..*)
    echo "build_upstream.sh: <upstream_dir> must be a relative path under the repo root" >&2
    exit 2
    ;;
esac
[ -f "$dir/Cargo.toml" ] || {
  echo "build_upstream.sh: $dir/Cargo.toml not found" >&2
  exit 2
}

# libssl-dev and pkg-config mirror the gitai-bin stage of server/Dockerfile (the slim rust image has neither).
# Only the upstream checkout is mounted (not the repo, whose .git/config could hold credentials); the binary
# lands in <dir>/target/release/git-ai on the host, which the e2e-runner sees at /work/<dir> (compose mounts the repo).
docker run --rm -v "$PWD/$dir:/work" -w /work -e OSS_BUILD=1 rust:1.90-bookworm \
  bash -c 'apt-get update -qq && apt-get install -y -qq --no-install-recommends pkg-config libssl-dev && cargo build --release --locked' >&2

echo "$dir/target/release/git-ai"

#!/usr/bin/env bash
# Release build of gitai-otel-helper (T19 step 6).
#   tools/otel-helper/build.sh [--out DIR] [TARGET ...]
# Builds `cargo build --release --target <t>` for each TARGET (default: the five release targets below) and writes the
# binaries as DIR/gitai-otel-helper-<target>[.exe] (default DIR: tools/otel-helper/dist) plus DIR/SHA256SUMS.
# Only the host target is built in CI. The other targets need their rust target (`rustup target add <t>`, asked of the
# owner first) and, for Linux and Windows from macOS, a linker for it; build those on a machine of that platform or
# in a container. Run `scripts/publish.sh <version> DIR` afterwards to upload.
set -euo pipefail

here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
out="$here/dist"
targets=()
while [ $# -gt 0 ]; do
  case "$1" in
    --out) out="$2"; shift 2 ;;
    -h|--help) sed -n '2,9p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) targets+=("$1"); shift ;;
  esac
done
if [ ${#targets[@]} -eq 0 ]; then
  targets=(aarch64-apple-darwin x86_64-apple-darwin x86_64-unknown-linux-gnu aarch64-unknown-linux-gnu x86_64-pc-windows-msvc)
fi

mkdir -p "$out"
for t in "${targets[@]}"; do
  echo "building $t" >&2
  cargo build --release --manifest-path "$here/Cargo.toml" --target "$t"
  ext=""
  case "$t" in *windows*) ext=".exe" ;; esac
  cp "$here/target/$t/release/gitai-otel-helper$ext" "$out/gitai-otel-helper-$t$ext"
done

cd "$out"
if command -v sha256sum >/dev/null 2>&1; then sums=(sha256sum); else sums=(shasum -a 256); fi
"${sums[@]}" gitai-otel-helper-* >SHA256SUMS
echo "wrote $out/SHA256SUMS" >&2

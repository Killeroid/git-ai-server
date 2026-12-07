# Vendored release files: source

Fetched 2026-12-03 (UTC) from the GitHub release `v1.7.7` of `git-ai-project/git-ai`, unchanged. The api serves them
byte for byte (`/worker/releases/{channel}/download/`), and computes `SHA256SUMS` over them at startup.

| File | URL | SHA-256 |
|---|---|---|
| `install.sh` | https://github.com/git-ai-project/git-ai/releases/download/v1.7.7/install.sh | `dfef83d01b276a94f3a99effa0bc34eb9df807a9494662b57f298c7efb53a5c0` |
| `install.ps1` | https://github.com/git-ai-project/git-ai/releases/download/v1.7.7/install.ps1 | `283eab9f589d942a63fff6c0af9605609008af6faaceb8960f7d73ccb58cd436` |

The same hashes are recorded in `SCRIPTS.sha256`, which the api checks at startup (a script edited in any way, even
keeping its `PINNED_VERSION` line, stops the api). Both values equal the lines in the release's own `SHA256SUMS`
(https://github.com/git-ai-project/git-ai/releases/download/v1.7.7/SHA256SUMS, itself
`32aae92af86a4a11bfab674352d11d30fd01a58f7a2d19a2024e1c401ffd71cf`). A second, independent fetch with `curl` returned
identical bytes for both scripts and for `SHA256SUMS`.

Each script carries `PINNED_VERSION="v1.7.7"` (`$PinnedVersion = 'v1.7.7'`) and the embedded checksums of the release
binaries (`git-ai-linux-x64`, `git-ai-linux-arm64`, `git-ai-macos-x64`, `git-ai-macos-arm64`, `git-ai-windows-*`). The
binary is downloaded from `https://github.com/git-ai-project/git-ai/releases/download/v1.7.7/...` and verified against
those; the pinned tag and the repository are not overridable by environment (`GIT_AI_RELEASE_TAG` is read only when
the tag is the placeholder).

## Licence and attribution

`install.sh` and `install.ps1` are copyright the git-ai project contributors, from https://github.com/git-ai-project/git-ai,
distributed under the Apache License 2.0; the licence text is in `LICENSE` (byte-identical to `LICENSE` in the `v1.7.7`
tree). The scripts are not modified.

## The pin (task PIN1)

The server and the release tag are one version: tag `v1.7.7` points (lightweight tag, no dereferencing needed) at commit
`cb36be43183841dfb378921eeb167469732667ce` (crate version 1.7.7). The addon, the worker `git-ai` binary, the e2e client and
the installers served here are all built from that commit or are its published release assets (09 section 10.8 TS23).
VERIFIED: same commit, upstream's `Cargo.lock` (`cargo install --locked`), `OSS_BUILD=1`, release mode, `git-ai --version` prints 1.7.7, and the installers byte for byte from the release assets. NOT VERIFIED / DIFFERENT: the release binary that clients download is built by upstream's `release.yml` (musl static targets `x86_64-unknown-linux-musl` and `aarch64-unknown-linux-musl`, Rust 1.93.0, `cargo build --release --target ... && strip`, with the `SENTRY_OSS` and `POSTHOG_API_KEY` secrets set at build time), while our worker and e2e binary is glibc (`rust:1.90-bookworm`, `cargo install --locked --git ... --rev`, no telemetry keys). Toolchain, libc, embedded telemetry keys and binary bytes therefore differ.

## Bumping the pin

See "Bump the pinned version" in `../README.md`: new tag, new scripts, new `SCRIPTS.sha256` and hashes here, e2e run
with that release binary, then deploy. The api refuses to start when the scripts differ from `SCRIPTS.sha256` or do not
carry the configured tag. Changing the pin is an owner decision.

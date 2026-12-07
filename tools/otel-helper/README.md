# gitai-otel-helper

A small command that signs a developer in to the git-ai Teams server once and prints the `Authorization` header that Claude Code's
`otelHeadersHelper` setting needs, so every OTel record Claude Code sends carries an identity the server issued (D51). It is one
static binary per platform (Rust, no runtime to install). It is a standalone Cargo project: it is not part of the pnpm workspace or the
server image.

## Install

Binaries are published by `scripts/publish.sh` to the `downloads` container and served by the api at
`{PUBLIC_BASE_URL}/downloads/gitai-otel-helper/<version>/<file>`, with a `SHA256SUMS` file beside them. Check the hash, then put the
binary where the managed settings expect it:

| Platform | File | Install path |
|---|---|---|
| macOS (Apple silicon, Intel) | `gitai-otel-helper-aarch64-apple-darwin`, `gitai-otel-helper-x86_64-apple-darwin` | `/usr/local/bin/gitai-otel-helper` |
| Linux, WSL | `gitai-otel-helper-x86_64-unknown-linux-gnu`, `gitai-otel-helper-aarch64-unknown-linux-gnu` | `/usr/local/bin/gitai-otel-helper` |
| Windows | `gitai-otel-helper-x86_64-pc-windows-msvc.exe` | `C:\Program Files\gitai\gitai-otel-helper.exe` |

Build from source: `cargo build --release --manifest-path tools/otel-helper/Cargo.toml` (Rust 1.90 from `rust-toolchain.toml`);
`tools/otel-helper/build.sh` builds the five release targets and writes `SHA256SUMS`.

## Sign in

```sh
gitai-otel-helper login --base-url https://gitai.example.com
```

It prints a URL and a code (`GITAI_USER_CODE=<code>` is also printed on its own line for scripts), tries to open the browser, and waits
while you approve the device in the web app. It uses the same OAuth device flow as `git-ai login` with the client id
`gitai-otel-helper`; the refresh token goes to the OS keychain (macOS Keychain, Windows Credential Manager, Secret Service on Linux,
service `gitai-otel-helper`, account = the server URL). Where there is no keychain (WSL, an SSH box, a container) it falls back to
`<config dir>/gitai-otel-helper/credentials.json`, created with mode 0600. You sign in once; the refresh token lasts about 90 days.

The server URL is, in order: `--base-url`, the environment variable `GITAI_OTEL_HELPER_BASE_URL`, then `api_base_url` in
`~/.git-ai/config.json`.

## Commands

| Command | What it does |
|---|---|
| `login [--base-url URL]` | device flow, stores the credentials, then proves it works and prints `Signed in as <email>` to stderr |
| `headers` | prints exactly one JSON object on stdout and exits 0, always: `{"Authorization":"Bearer <jwt>"}`, or `{}` when it cannot get a token |
| `status` | prints who is signed in and when the cached OTel token expires; exit 0 when signed in, 1 when not |
| `logout` | deletes the stored credentials and the cached token |

`headers` is what Claude Code runs. It prints the cached OTel token while it has more than 5 minutes left (no network call). Otherwise it
renews the OAuth access token if needed, asks `POST /v1/otel/token` for a new OTel token (valid for one hour), caches it and prints the
header. Every HTTP call has a 3 s timeout and the whole command a 5 s budget. If the sign-in has expired it deletes the credentials,
prints `{}` and logs `sign-in expired; run gitai-otel-helper login`; on a network error it prints `{}` (or the cached token while it has
not expired).

## Wire it into Claude Code

Managed settings (T20 renders this from `deploy/client-config/claude-code/managed-settings.helper.json.tmpl`):

```json
{
  "otelHeadersHelper": "/usr/local/bin/gitai-otel-helper headers",
  "env": { "CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS": "1500000" }
}
```

Windows: `"otelHeadersHelper": "C:\\Program Files\\gitai\\gitai-otel-helper.exe headers"`. `1500000` ms is 25 minutes, below the one-hour
token lifetime. With the helper in place the managed settings must **not** also set `OTEL_EXPORTER_OTLP_HEADERS` (that is the pilot
variant with the shared token). The setting `otelHeadersHelper` and the variable `CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS` are
documented at code.claude.com/docs/en/monitoring-usage (default debounce 1,740,000 ms, 29 minutes). Dynamic headers apply only to the
`http/protobuf` and `http/json` exporters, not gRPC. Because Claude Code may keep a header for up to the debounce period, the OTel token
lifetime (`OTEL_TOKEN_TTL_SECONDS`, default 3600) must stay above about 35 minutes.

The helper refuses a server URL that is not `https` (plain `http` only for `localhost`, `127.0.0.1` and `*.localtest.me`) and never
follows redirects. It treats only a 401 or a 400 `invalid_grant` from the refresh call as a sign-out; any other failure keeps the
credentials and the cached token is used while it is valid.

## Troubleshooting

- **Log file:** `<cache dir>/gitai-otel-helper/helper.log` (macOS `~/Library/Caches/gitai-otel-helper/`, Linux
  `~/.cache/gitai-otel-helper/`, Windows `%LOCALAPPDATA%\gitai-otel-helper\`), rotated at 1 MB. It never contains tokens.
- `gitai-otel-helper status` shows the account and the expiry. `gitai-otel-helper headers` prints `{}` when nobody is signed in.
- `not signed in` in the log: run `gitai-otel-helper login`. `sign-in expired`: the refresh token expired or was revoked (for example the
  account was deactivated); sign in again.
- A deactivated person's cached OTel token keeps working until it expires (at most one hour); no new one is issued.
- TLS errors against a server with a company CA: the helper trusts the bundled roots and the operating system's trust store (on Linux also
  `SSL_CERT_FILE`, `SSL_CERT_DIR`).
- The server answers 429 when one person asks for more than 120 tokens in an hour; the helper then prints the cached token or `{}`.

## Development

```sh
cargo test --manifest-path tools/otel-helper/Cargo.toml     # tests against a mock server, injected clock and sleep
cargo clippy --manifest-path tools/otel-helper/Cargo.toml --all-targets -- -D warnings
task otel-helper:linux                                       # Linux build for the e2e runner, into target-linux/
```

`scripts/publish.sh <version> <dir>` writes `SHA256SUMS` for the binaries in `<dir>` and uploads both to
`downloads/gitai-otel-helper/<version>/` with `az storage blob upload-batch` (run it after `az login`, with `AZURE_STORAGE_ACCOUNT` set).

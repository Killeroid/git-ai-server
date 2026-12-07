# Client configuration (T20)

What a rollout puts on developer machines, and the pinned release files the api serves to the CLI's self-update.

| Path | What it is |
|---|---|
| `releases/PINNED_VERSION` | The pinned release tag (one line). `GITAI_PINNED_VERSION` overrides it; the api refuses to start unless the scripts carry that tag. |
| `releases/install.sh`, `install.ps1` | Upstream's version-pinned installers, vendored unchanged; served byte for byte. `SOURCE.md` has URLs, SHA-256 values and how the tag was chosen. |
| `git-ai/config.json.tmpl` | `~/.git-ai/config.json`: HTTPS `api_base_url`, `notes_backend.kind` `http`, no API key, version checks and auto-update on (so the binary's own default does not matter; CMP-008). |
| `claude-code/managed-settings.pilot.json.tmpl` | Claude Code managed settings, shared OTLP token (D51 pilot). |
| `claude-code/managed-settings.traces-pilot.json.tmpl` | The pilot file plus trace export, for the trace pilot group only (OTL-016). |
| `claude-code/managed-settings.helper.json.tmpl` | Per-user tokens: no `OTEL_EXPORTER_OTLP_HEADERS`, `otelHeadersHelper` runs `gitai-otel-helper headers` (T19). |
| `install/install-unix.sh.tmpl`, `install-windows.ps1.tmpl` | The one-line installs shown on `/install` (T13), with a fresh nonce. |
| `install/install-unix-verified.sh.tmpl` | The checked variant: downloads `install.sh` to a temp file, runs `sha256sum -c` (or `shasum -a 256 -c`) against the hash in `releases/SCRIPTS.sha256`, and only then runs it. Use it where the one-liner's `curl \| bash` is not acceptable. |
| `releases/SCRIPTS.sha256` | The SHA-256 of the two vendored scripts. The api refuses to start unless the files match it, and `render.py` renders the hashes into the verified template. |
| `releases/LICENSE` | Apache-2.0 text of upstream, which the vendored scripts come from. |
| `render.py` | Stdlib-only renderer. |

All four OTel content flags (`OTEL_LOG_USER_PROMPTS`, `OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_RAW_API_BODIES`,
`OTEL_LOG_TOOL_CONTENT`) are `"0"` in every template (D12, PRV-014). The shared token is a secret: it appears only in
a rendered file, never in git.

## Things to know

- The Unix and Windows install templates **overwrite** `~/.git-ai/config.json` (the config is written before the install
  so `exchange-nonce` and token refreshes use the same base URL). Merge by hand where a developer has other keys.
- `GIT_AI_RELEASE_TAG` in the one-liners is a **no-op**: the vendored scripts read it only when their `PINNED_VERSION`
  is a placeholder, and it is not (`install.sh` line 201). The pin comes from the script itself.
- Helper binaries under `/downloads/gitai-otel-helper/{version}/` are served with `Cache-Control: public,
  max-age=86400`: **never republish a file under a version that was already published**; publish a new version.

## Render

```sh
uv run deploy/client-config/render.py deploy/client-config/git-ai/config.json.tmpl \
  --set API_BASE_URL=https://gitai.example.com --out config.json
uv run deploy/client-config/render.py deploy/client-config/claude-code/managed-settings.pilot.json.tmpl \
  --set API_BASE_URL=https://gitai.example.com --set OTEL_SHARED_TOKEN=... --out managed-settings.json
uv run deploy/client-config/render.py deploy/client-config/install/install-unix.sh.tmpl \
  --set API_BASE_URL=https://gitai.example.com --set NONCE=...
```

Placeholders: `API_BASE_URL` (required; must be `https://`, no trailing slash), `PINNED_VERSION` (default
`releases/PINNED_VERSION`), `NONCE`, `OTEL_SHARED_TOKEN`, `OTEL_HELPER_COMMAND` (default
`/usr/local/bin/gitai-otel-helper headers`); `GIT_AI_CONFIG_JSON_ONELINE` is computed. Every value is checked against
a strict pattern before substitution, JSON values are escaped, and the exit code is 1 on an invalid value, an http
base URL or a placeholder left unreplaced.

## Where managed settings go

| OS | Path |
|---|---|
| macOS | `/Library/Application Support/ClaudeCode/managed-settings.json` |
| Linux, WSL | `/etc/claude-code/managed-settings.json` |
| Windows | `C:\Program Files\ClaudeCode\managed-settings.json` |

Source: Claude Code's public documentation, https://code.claude.com/docs/en/managed-settings (confirmed by the
coordinator's review on 2026-12-03; I did not read that page myself). It also documents a `managed-settings.d/`
drop-in directory next to each file.

## Evidence for the Claude Code names (read 2026-12-02)

Source: https://code.claude.com/docs/en/monitoring-usage.md (first 100000 characters read). Documented there:
`CLAUDE_CODE_ENABLE_TELEMETRY` (`1`), `OTEL_METRICS_EXPORTER` and `OTEL_LOGS_EXPORTER` (`otlp`),
`OTEL_TRACES_EXPORTER` (`otlp`, beta), `OTEL_EXPORTER_OTLP_PROTOCOL` (`http/protobuf`), `OTEL_EXPORTER_OTLP_ENDPOINT`,
`OTEL_EXPORTER_OTLP_HEADERS` (`key=value` pairs), `OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE` (`delta`),
`OTEL_METRICS_INCLUDE_REPOSITORY` (`true`; Claude Code v2.1.269 or later), `OTEL_LOG_USER_PROMPTS`,
`OTEL_LOG_ASSISTANT_RESPONSES`, `OTEL_LOG_RAW_API_BODIES`, `OTEL_LOG_TOOL_CONTENT` (all default disabled; `0` keeps them
off), `CLAUDE_CODE_ENHANCED_TELEMETRY_BETA` (`1`, span tracing), `CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS`
(milliseconds, default 1740000) and the settings key `otelHeadersHelper` (a path or command line printing a JSON object of
header pairs). The page also says Claude Code ignores these OTEL variables in a repository's `.claude/settings.json`,
which is why they are delivered as managed settings. The task's `1500000` debounce is a value, not a name; it is below the
documented default. `OTEL_LOG_RAW_API_BODIES` is documented with values `1` or `file:<dir>`; `0` is "not enabled".

## Bump the pinned version

1. Choose the release tag (see `releases/SOURCE.md`): the same tag and commit the server pins (09 section 1: addon,
   worker binary, e2e client and these installers are one release commit; the served binary is built by upstream's release workflow, see `releases/SOURCE.md` for what is and is not verified). Changing the pin is an owner decision.
2. Download `install.sh` and `install.ps1` of that release unchanged; check `PINNED_VERSION` and the embedded
   checksums are not placeholders.
3. Update `releases/PINNED_VERSION`, replace the two scripts, put their new SHA-256 values in `releases/SCRIPTS.sha256`
   (`shasum -a 256 install.sh install.ps1`, format `<hash>  <name>`) and in `releases/SOURCE.md`, and update the unit
   test `script_hashes_match_source_md`, which pins the hashes literally. Keep `releases/LICENSE` in step with upstream.
4. Run `task test:e2e -- -k T20` with that release binary as `E2E_CLIENT_GITAI_BIN`, then deploy.

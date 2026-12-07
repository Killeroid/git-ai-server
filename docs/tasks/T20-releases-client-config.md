# T20 — `/worker/releases` (pinned version) and client config templates

> Incorporates 09 §10 amendments: A1, C4, F3, G27, G33, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M3 |
| Wave | 5 |
| Size | M |
| Depends on | T08, T09 |
| Blocks | T13, T45 |
| Implements | OTL-019, CMP-004, CMP-005, CMP-008, CMP-009, PRV-014, CMP-010 (partly: pinned tag and install templates; MDM packaging is T45), OTL-016 (partly: trace export only in the trace-pilot template), CMP-006 (partly: templates refuse a non-HTTPS base URL), CMP-002 (partly: `/worker/releases` responses) |
| Branch | `task/T20-releases-client-config` |

**Goal:** serve the CLI's self-update endpoints with only the pinned git-ai version on every channel, serve the version-pinned install scripts, and ship the client configuration templates (git-ai `config.json`, Claude Code managed settings, install one-liners).

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/api exec vitest run releases` and `task test:e2e -- -k T20` exit 0, and `curl -fsS $BASE/worker/releases | jq .channels.latest.version` prints the pinned tag.

## Goal
Clients only ever run the git-ai version the server has been tested against (D50). The api serves the CLI's self-update endpoints with exactly one version on every channel, and serves version-pinned install scripts. This task also produces the client configuration templates every rollout uses: the git-ai `config.json`, the two variants of Claude Code `managed-settings.json` (pilot shared token, and per-user helper), and the one-line install commands.

## Read first
- SPECS.md §9 (CMP-004, CMP-005, CMP-008, CMP-009, CMP-010), §8 OTL-016, §18 PRV-014.
- 09 §2, §4.2 (row `/worker/releases`), §7 (`GITAI_PINNED_VERSION`, `PUBLIC_BASE_URL`), §9
- 05 §0 F1 (config keys and precedence), §0 F7 (updates come from our server), §2.4 (install nonce), §9 (releases contract)
- 02 D12, D28, D50, D51; 01 F7, F11

## Context
- **How the CLI updates (05 §9, upstream `src/commands/upgrade.rs`):**
  1. `GET {api_base_url}/worker/releases` (5 s timeout; status code ignored; body must parse) → `{"channels": {"<channel>": {"version": "<tag>", "checksum": "<sha256 hex>"}}}`. Channels: `latest`, `next`, `enterprise-latest`, `enterprise-next`. The client reads only its configured channel (`update_channel`, default `latest`). `version` is a tag like `v1.7.7`; the client turns it into semver by stripping `enterprise-`, `v`, and anything after `-` or `+`. It upgrades only when that semver is newer than its own.
  2. `GET {base}/worker/releases/{channel}/download/SHA256SUMS` → 200; the SHA-256 of these exact bytes must equal `channels[channel].checksum`. Lines are `<hash>␣␣<filename>` (two spaces).
  3. `GET {base}/worker/releases/{channel}/download/install.sh` (Windows `install.ps1`) → 200; its SHA-256 must match its SHA256SUMS line. The client runs it with `GIT_AI_RELEASE_TAG=<version>`.
- **Upstream release assets** (upstream `.github/workflows/release.yml`): each GitHub release of `git-ai-project/git-ai` publishes `install.sh` and `install.ps1` with `__VERSION_PLACEHOLDER__` and `__CHECKSUMS_PLACEHOLDER__` already replaced by that release's tag and binary checksums, plus `SHA256SUMS`, the binaries `git-ai-<os>-<arch>`, macOS `.pkg` installers and the MDM login-start scripts. The pinned `install.sh` downloads the binary from `https://github.com/git-ai-project/git-ai/releases/download/<tag>/git-ai-<os>-<arch>` and verifies it against the embedded checksums.
- **Install nonce** (05 §2.4): `install.sh` runs `git-ai exchange-nonce` when both `INSTALL_NONCE` and `API_BASE` are set. `install.ps1` at the pinned commit has **no** nonce support, so Windows users run `git-ai login` after installing.
- **Config precedence (05 §0 F1):** in `~/.git-ai/config.json` the file's `api_base_url` beats env `GIT_AI_API_BASE_URL`. `notes_backend.kind` must be `"http"`. `disable_version_checks`/`disable_auto_updates` default to true in non-OSS builds and false in official builds, so the template sets them explicitly. OAuth panics on a non-HTTPS base URL. `prompt_storage` and `exclude_prompts_in_repositories` are no-ops at the pinned commit (exclusion is server-side, D25), so the template doesn't set them.
- **Pinned commit vs release tag:** the server pins upstream **commit** `cb36be43…` (crate version 1.7.7) for parsing; clients install a **release tag**. They must be wire-compatible. Step 1 picks the tag and proves compatibility.

## You own
- `server/packages/api/src/routes/releases.ts` (replace T08's stub), `server/packages/api/src/routes/releases.test.ts` (unit tests)
- `deploy/client-config/` (whole directory)
- `tests/e2e/test_T20_releases.py`

## Interfaces you provide
- `GET /worker/releases` → 200, `Content-Type: application/json`, `Cache-Control: no-cache`:
  ```json
  {"channels": {
     "latest":            {"version": "<GITAI_PINNED_VERSION>", "checksum": "<sha256 of SHA256SUMS bytes>"},
     "next":              {"version": "<same>", "checksum": "<same>"},
     "enterprise-latest": {"version": "<same>", "checksum": "<same>"},
     "enterprise-next":   {"version": "<same>", "checksum": "<same>"}}}
  ```
- `GET /worker/releases/{channel}/download/SHA256SUMS` → `text/plain`, body exactly:
  ```
  <sha256(install.ps1)>  install.ps1
  <sha256(install.sh)>  install.sh
  ```
  (sorted by filename, `\n` line endings, trailing newline).
- `GET /worker/releases/{channel}/download/install.sh` and `/install.ps1` → the vendored, version-pinned scripts, byte-for-byte (`text/x-shellscript` / `text/plain`).
- `GET /downloads/gitai-otel-helper/{version}/{file}` (09 §10 G27, OTL-019): no auth. Read `gitai-otel-helper/{version}/SHA256SUMS` from `stores.blobContainer("downloads")`; if it is missing, or `{file}` is not a file name listed in it (exact match; reject `..`, `/` and `\` before any Blob call), → 404 `{"error": "not found"}`. Otherwise stream the blob with `Content-Type: application/octet-stream` (`text/plain` for `SHA256SUMS`) and `Cache-Control: public, max-age=86400`.
- Unknown channel or file → 404 with the CLI error body `{"error": "not found"}` (09 §10 C4; `/worker/*` routes use the CLI shape). No auth required; if auth headers are present, ignore them.
- `deploy/client-config/` layout:
  ```
  README.md
  render.py                                  # stdlib-only; `uv run deploy/client-config/render.py --help`
  releases/PINNED_VERSION                    # e.g. v1.7.7 (one line)
  releases/install.sh                        # vendored from the GitHub release of that tag
  releases/install.ps1
  releases/SOURCE.md                         # URLs + SHA-256 of the vendored files, date fetched
  git-ai/config.json.tmpl
  claude-code/managed-settings.pilot.json.tmpl
  claude-code/managed-settings.helper.json.tmpl
  install/install-unix.sh.tmpl               # one-liner shown on /install
  install/install-windows.ps1.tmpl
  ```

## Interfaces you consume
- `@gitai/core` `Config` (`GITAI_PINNED_VERSION`, `PUBLIC_BASE_URL`). If `GITAI_PINNED_VERSION` is unset, use the content of `releases/PINNED_VERSION`.
- T19's helper binary name and path (`gitai-otel-helper headers`) for the helper template.
- The public OTLP path `/v1/otlp` (the api OTLP proxy by default, T19; the collector directly in `oidc` or `shared` mode, T18; 09 §10 G33). The managed-settings template is the same in every mode.

## Steps
1. **Choose the pinned release tag.** In a full clone of upstream (`git clone https://github.com/git-ai-project/git-ai`), run `git tag --contains cb36be43183841dfb378921eeb167469732667ce | sort -V | head -1` and `git tag --points-at cb36be43…`. Prefer a tag pointing exactly at the commit; otherwise the earliest tag containing it whose `Cargo.toml` version is 1.7.7. If no tag fits, stop and report (the server pin may need to move to a release commit). Write the tag to `releases/PINNED_VERSION`.
2. **Vendor the scripts.** Download `install.sh`, `install.ps1` and `SHA256SUMS` from `https://github.com/git-ai-project/git-ai/releases/download/<tag>/`. Check that `install.sh` contains `PINNED_VERSION="<tag>"` and a non-placeholder `EMBEDDED_CHECKSUMS`. Commit `install.sh` and `install.ps1` unchanged to `releases/`; record URLs and SHA-256 values in `releases/SOURCE.md`.
3. **Implement `routes/releases.ts`:**
   - Read the scripts as bytes at startup with `node:fs/promises` `readFile` from `deploy/client-config/releases/` (path resolved from the repo or image app root; 09 §10 F3 requires T02's api image to include `deploy/client-config/releases/`; see TypeScript notes). Never decode them as text before hashing or serving: keep `Buffer`s.
   - At startup (`onStartup`) build a `ReleaseBundle { version: string; sums: Buffer; sums_sha: string; install_sh: Buffer; install_ps1: Buffer }` once and keep it in module state; hashes use `node:crypto` SHA-256. Startup check: the `PINNED_VERSION="…"` line inside `INSTALL_SH` must equal the configured version; if not, fail startup with a clear error (throw from `onStartup`) (a wrong pairing would make clients loop on upgrades).
   - Handlers per "Interfaces you provide". Channel must be one of the four names; file must be one of the three names.
4. **Templates** (use `{{NAME}}` placeholders; `render.py` replaces them and fails on any unreplaced `{{`):
   - `git-ai/config.json.tmpl`:
     ```json
     {
       "api_base_url": "{{API_BASE_URL}}",
       "notes_backend": { "kind": "http" },
       "update_channel": "latest",
       "disable_version_checks": false,
       "disable_auto_updates": false
     }
     ```
   - `claude-code/managed-settings.pilot.json.tmpl` (shared token, D51 pilot):
     ```json
     {
       "env": {
         "CLAUDE_CODE_ENABLE_TELEMETRY": "1",
         "OTEL_METRICS_EXPORTER": "otlp",
         "OTEL_LOGS_EXPORTER": "otlp",
         "OTEL_EXPORTER_OTLP_PROTOCOL": "http/protobuf",
         "OTEL_EXPORTER_OTLP_ENDPOINT": "{{API_BASE_URL}}/v1/otlp",
         "OTEL_EXPORTER_OTLP_HEADERS": "Authorization=Bearer {{OTEL_SHARED_TOKEN}}",
         "OTEL_EXPORTER_OTLP_METRICS_TEMPORALITY_PREFERENCE": "delta",
         "OTEL_METRICS_INCLUDE_REPOSITORY": "true",
         "OTEL_LOG_USER_PROMPTS": "0",
         "OTEL_LOG_ASSISTANT_RESPONSES": "0",
         "OTEL_LOG_RAW_API_BODIES": "0",
         "OTEL_LOG_TOOL_CONTENT": "0"
       }
     }
     ```
     Traces stay off here (D13); a third file `managed-settings.traces-pilot.json.tmpl` adds `"OTEL_TRACES_EXPORTER": "otlp"` and `"CLAUDE_CODE_ENHANCED_TELEMETRY_BETA": "1"` for the trace pilot group.
   - `claude-code/managed-settings.helper.json.tmpl`: same `env` block **without** `OTEL_EXPORTER_OTLP_HEADERS`, plus `"CLAUDE_CODE_OTEL_HEADERS_HELPER_DEBOUNCE_MS": "1500000"` in `env` and top-level `"otelHeadersHelper": "{{OTEL_HELPER_COMMAND}}"` (default `/usr/local/bin/gitai-otel-helper headers`).
   - Verify every env var name above against the current Claude Code monitoring and settings docs (https://code.claude.com/docs/en/monitoring-usage.md and the settings page) and list the evidence in `README.md`. If a name differs, use the documented one and note it.
   - `install/install-unix.sh.tmpl` (one line; the `/install` page shows it with a fresh nonce):
     ```sh
     mkdir -p ~/.git-ai && printf '%s' '{{GIT_AI_CONFIG_JSON_ONELINE}}' > ~/.git-ai/config.json && curl -fsSL {{API_BASE_URL}}/worker/releases/latest/download/install.sh | INSTALL_NONCE={{NONCE}} API_BASE={{API_BASE_URL}} bash
     ```
     The config is written **before** install so that `exchange-nonce` and later token refreshes use the same base URL (05 §2.4).
   - `install/install-windows.ps1.tmpl`: create `$HOME\.git-ai\config.json` with the rendered JSON, then `irm {{API_BASE_URL}}/worker/releases/latest/download/install.ps1 | iex`, then `git-ai login`.
5. **`render.py`** (stdlib only): `render.py <template> --set KEY=VALUE ... [--out FILE]`; `GIT_AI_CONFIG_JSON_ONELINE` is computed from the rendered `config.json.tmpl` (compact JSON). Exit 1 if a placeholder remains or `API_BASE_URL` isn't `https://`.
6. **README.md**: what each file is, who installs it where (macOS managed settings: `/Library/Application Support/ClaudeCode/managed-settings.json`; Linux/WSL: `/etc/claude-code/managed-settings.json`; Windows: the path given in the current Claude Code docs ⚠ verify), how to render, how to bump the pinned version (repeat steps 1–2, run the e2e suite with that release binary, then deploy).

## Rules and edge cases
- All four channels return the same version. Never return a version the server hasn't been tested with.
- The checksum must be computed over the exact bytes served; don't re-encode line endings.
- The content-flag env vars are always `"0"` in every template (D12). A test enforces it.
- The shared OTel token is a secret: it only appears in a rendered file, never in git.
- If a developer's binary is newer than the pinned version, the client won't downgrade; T31's client-health view shows it.

## Tests to write
Write these before the code they test.

Unit tests (`server/packages/api/src/routes/releases.test.ts`; `pnpm --filter @gitai/api exec vitest run releases`):
1. `sums_checksum_matches` — `sha256(bundle.sums) == bundle.sums_sha`, and each SHA256SUMS line hashes the embedded script.
2. `version_mismatch_fails_startup` — building the bundle with version `v0.0.1` against the embedded script throws.
3. `semver_parse_like_client` — for `v1.7.7`, `enterprise-v1.7.7`, `v1.7.7-rc1`, our helper that mimics the client's rule returns `1.7.7` (guards the tag format).

E2E (`tests/e2e/test_T20_releases.py`; tests 7–9 use T09 fixtures, and T09 is in the same wave: if its `conftest.py` isn't merged yet, mark those tests `pytest.mark.skip(reason="needs T09")` and enable them once it lands):
4. `test_channels_document` — `GET /worker/releases` has four channels, all `version == PINNED_VERSION`.
5. `test_checksum_chain` — download SHA256SUMS and install.sh for `latest`; verify the chain exactly as the client does.
6. `test_unknown_channel_404` — `/worker/releases/beta/download/install.sh` → 404; `/worker/releases/latest/download/evil.sh` → 404; both bodies are `{"error": …}` with a string value.
7. `test_cli_does_not_upgrade` — in a `dev_user` HOME with `disable_version_checks=false`, run the pinned binary's update check (`git-ai upgrade --check` or the equivalent subcommand at the pinned commit ⚠ verify the name) → reports up to date and makes no download.
8. `test_templates_render` — `uv run deploy/client-config/render.py` for each template with sample values produces valid JSON (for `.json.tmpl`) and contains no `{{`.
9. `test_content_flags_off` — every rendered managed-settings file has the four content flags equal to `"0"` and an endpoint starting with `https://`; each contains `CLAUDE_CODE_ENABLE_TELEMETRY=1`, `OTEL_METRICS_EXPORTER`, `OTEL_LOGS_EXPORTER`, `OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_METRICS_INCLUDE_REPOSITORY=true`; the helper variant has `otelHeadersHelper` and no `OTEL_EXPORTER_OTLP_HEADERS`; only the trace-pilot variant sets `OTEL_TRACES_EXPORTER` (CMP-009, PRV-014, OTL-016).
10. `test_git_ai_config_template` — the rendered `config.json` has `notes_backend.kind == "http"`, an `https://` `api_base_url`, and no `api_key` key (CMP-008).
11. `test_render_rejects_http` — `render.py` with `API_BASE_URL=http://x` exits 1.
12. `test_no_auth_needed` — `GET /worker/releases` with no credentials → 200, and with a bogus `Authorization` header → 200.

## Tests added for the helper downloads (OTL-019)
- `downloads_serves_listed_files` (vitest, in-memory `BlobStore` fake): put `SHA256SUMS` and `gitai-otel-helper-darwin-arm64` under `gitai-otel-helper/v0.1.0/`; GET both → 200 with matching bytes; GET an unlisted file → 404; GET `v9.9.9/SHA256SUMS` → 404; `{file}` = `..%2Fx` → 404 and no Blob call.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `releases/PINNED_VERSION`, `install.sh`, `install.ps1`, `SOURCE.md` committed; `SOURCE.md` records how the tag was chosen.
- [ ] `curl -fsS $BASE/worker/releases | jq -r .channels.latest.version` prints the pinned tag.
- [ ] The checksum chain verifies (test 5) and the pinned CLI reports no upgrade (test 7).
- [ ] `pnpm --filter @gitai/api exec vitest run releases` exits 0 (the bundle build is deterministic: a test builds it twice and gets identical bytes and checksum).
- [ ] `task test:e2e -- -k T20` exits 0.
- [ ] `render.py` renders every template; README lists install paths and the evidence for env var names.
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`).
- [ ] Hand-off notes filled in; the PR description lists the Implements IDs, and its Evidence block is the real, unedited output of the Definition-of-done commands above, run on a committed tree (never retyped or summarised).

## Out of scope
- Hosting binaries ourselves (clients download from GitHub releases; an internal mirror is a follow-up if GitHub is blocked). MDM packaging and login-start scripts (T45). The `/install` page UI (T13). OTel helper (T19).

## Hand-off notes
- For T13: the `/install` page renders `install/install-unix.sh.tmpl` with `API_BASE_URL = PUBLIC_BASE_URL`, `NONCE` from `POST /v1/install-nonce`, and `GIT_AI_CONFIG_JSON_ONELINE` from the config template; Windows users get `install-windows.ps1.tmpl` (no nonce).
- For T02: the api image build must include `deploy/client-config/releases/` (the scripts are read at startup, no longer compiled in; 09 §10 F3).
- For the integrator: T13 renders `install/install-unix.sh.tmpl` on `/install` but does not depend on this task in the 08 index; either add the dependency or have T13 read the template at runtime.
- For T44: the drift job should also check whether a newer upstream release exists and open an issue proposing a bump.
- For T45: upstream release assets also include notarized macOS `.pkg` installers and the MDM login-start scripts.
- Windows has no install-nonce support at the pinned commit.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
Most of this task (templates, `render.py`, vendored scripts, Python e2e tests) is language-neutral and unchanged. Only the route module and its unit tests moved to TypeScript.
1. **Embedding the scripts.** Rust used `include_bytes!`. In Node the scripts are read at startup. Why it matters: the image must contain them, or startup fails. Suggested default: T02's Dockerfile copies `deploy/client-config/releases/` to `<app root>/deploy/client-config/releases/` (09 §10 F3 already requires the folder in the build context) and the route resolves it from the app root. If T02 chooses another path, a `RELEASES_DIR` env var would be a 09 §7 contract change (ask first); until then use the app-root path.
2. **`/downloads/...` streaming.** Use the `BlobStore.get` bytes (the `BlobStore` contract in 09 §5.1 has no stream method); helper binaries are a few MB, so reading into memory is acceptable. A streaming `get` would be a 09 §5.1 change.
3. **Cache headers.** Fastify must send `Cache-Control` and exact `Content-Type` as listed; send `Buffer` replies so Fastify does not re-encode them.
- **Audit 2026-12-02: item 1 is RESOLVED.** 09 §7 adds `CLIENT_CONFIG_DIR` (default `/app/deploy/client-config`); the route reads `releases/` from it. No `RELEASES_DIR`.

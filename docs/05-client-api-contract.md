# 05 — git-ai CLI ⇄ Server Wire Contract

Source of truth: open-source `git-ai` CLI (Rust, Apache-2.0), extracted at the commit pinned when this file was written (crate 1.7.6, 2026-10-20). The pin is now release v1.7.7, commit `cb36be43183841dfb378921eeb167469732667ce` (09 §10.8 TS23); task PIN1 re-checked every upstream change in between (`docs/handoffs/PIN1.md`) and found none that touches this contract.
All `file:line` citations are relative to the root of the originally analysed clone. The server described here must be wire-compatible with the **stock, unmodified** CLI.

Already specified elsewhere (copied verbatim, do not re-derive):
- `reference/notes-backend-spec.md` — `POST /worker/notes/upload`, `GET /worker/notes/?commits=` (discrepancies vs the actual client are listed in §5.1).
- `reference/git_ai_standard_v3.0.0.md` — format of the authorship note string (`authorship/3.0.0`) carried by notes and by metrics `authorship_note` fields.

Convention: **UNVERIFIED** = not proven from the source at this commit.

---

## 0. Findings (answers to the specific questions)

### F1. Pointing the CLI at a custom server

| Setting | Config-file key (`~/.git-ai/config.json`) | Env var | Precedence / default | Evidence |
|---|---|---|---|---|
| API base URL | `api_base_url` | `GIT_AI_API_BASE_URL` | **file wins over env**, then default `https://usegitai.com` | src/config.rs:20, 1084-1088 |
| API key | `api_key` | `GIT_AI_API_KEY` | **env wins over file**; empty string ignored | src/config.rs:1124-1133 |
| Notes backend kind | `notes_backend.kind` = `"git_notes"` \| `"http"` | `GIT_AI_NOTES_BACKEND_KIND` (`http`, `git_notes`, `git-notes`) | env > file > default. **Default is `http` when an api_key is set and no notes_backend is configured anywhere; else `git_notes`** | src/config.rs:27-45, 1191-1212 |
| Notes backend URL | `notes_backend.backend_url` | `GIT_AI_NOTES_BACKEND_URL` | env > file > `api_base_url` | src/config.rs:1200, 1334-1342 |
| Prompt storage | `prompt_storage` (`default`\|`notes`\|`local`), `default_prompt_storage`, `include_prompts_in_repositories`, `exclude_prompts_in_repositories` | — | default `"default"` | src/config.rs:120-150, 1090-1122, 592-637 |
| Custom attributes (attached to metrics attr pos 30) | `custom_attributes` (map string→string) | `GIT_AI_CUSTOM_ATTRIBUTES` (JSON object; env keys override) | merged | src/config.rs:1359-1389 |
| Author override | `author.name`, `author.email` | — | overlays git committer ident (affects `X-Author-Identity`, metrics `author`) | src/config.rs:63-71; src/api/client.rs:134-145 |
| Update channel | `update_channel` (`latest`,`next`,`enterprise-latest`,`enterprise-next`) | — | default `latest` | src/config.rs:200-229, 1072-1076 |
| Version checks / auto-update | `disable_version_checks`, `disable_auto_updates` | — | **default disabled (true)** unless binary built with `OSS_BUILD=1` | src/config.rs:1060-1071 |
| Feature flags | `feature_flags.{auth_keyring,daemon_log_upload,...}` | `GIT_AI_<FLAG>` e.g. `GIT_AI_AUTH_KEYRING=true` | `daemon_log_upload` default **true**, `auth_keyring` default false | src/feature_flags.rs:80-106 |
| Enterprise Sentry DSN | `telemetry_enterprise_dsn` | `SENTRY_ENTERPRISE` | optional (Sentry store protocol, not our API) | src/daemon/telemetry_worker.rs:1501-1510 |

- Config file path: `~/.git-ai/config.json` (UTF-8, BOM tolerated) — src/config.rs:1520-1537. Credentials: keyring (if flag on) else `~/.git-ai/internal/credentials` — src/auth/credentials.rs:33-89. Distinct id: `~/.git-ai/internal/distinct_id` — src/config.rs:1562-1570.
- `prompt_storage`: at this commit `effective_prompt_storage()` and `PromptStorageMode` are referenced **only** inside src/config.rs and src/commands/config.rs (grep). The value is parsed/displayed but no upload path consults it. Treat as **no-op at this commit** (UNVERIFIED as to intent).
- **No org/MDM-pushed config mechanism** in the client. No remote-config endpoint, no system-wide config path (grep for `/etc/git-ai`, `ProgramData`, `managed`, `policy` finds only agent-hook markers). `src/mdm/` is the agent-hook installer, not config management. The MDM scripts in `mdm/` only register `git-ai bg start` at login and can bake env vars into the launch definition via `--env KEY=VALUE` (e.g. `GIT_AI_API_BASE_URL`) — mdm/README.md:61-63. Org rollout therefore = ship `~/.git-ai/config.json` and/or env vars yourself; install-time auto-login via `INSTALL_NONCE` + `API_BASE` env (§2.4).
- Caveat: OAuth (`login`, refresh) **panics** if `api_base_url` is not `https://` in release builds (src/auth/client.rs:16-25, 38-48). Refresh is attempted inside every `ApiContext::new` when the access token is near expiry (src/api/client.rs:21-65), so a non-HTTPS base URL + stored credentials can crash the process. Use HTTPS.

### F2. Claude Code session_id

- Hook payload: `session_id` field of the Claude Code hook JSON (fallback: file stem of `transcript_path`) — src/commands/checkpoint_agent/presets/claude.rs:60-65. Transcript sweeps use the transcript file stem (`<uuid>.jsonl`) — src/streams/agents/claude.rs:115-123.
- That raw value is the Claude Code session UUID and is sent as **`external_session_id`** (attr pos 23) — src/daemon/checkpoint.rs:199, 239; presets/claude.rs:86, 101.
- git-ai's own **`session_id`** (attr pos 24) is **derived**: `"s_" + first 14 hex chars of SHA-256("claude:" + <uuid>)` — src/authorship/authorship_log_serialization.rs:489-498. Tool string for Claude is `"claude"`.
- Whether Claude Code's OTel `session.id` equals the hook `session_id` is a Claude Code fact, not provable from git-ai source: **UNVERIFIED** (expected equal). Join OTel on `external_session_id`, or recompute `s_`-hash server-side.
- Per-event override in transcripts: if a transcript line has its own session id, the event's `session_id`/`external_session_id` are recomputed the same way — src/daemon/stream_worker.rs:1146-1151.

### F3. `git-ai ci github run` / `ci gitlab run` / `ci local`

| Aspect | Answer | Evidence |
|---|---|---|
| github inputs | `GITHUB_EVENT_NAME` (must be `pull_request`, else no-op exit 0), `GITHUB_EVENT_PATH` (payload), optional `GITHUB_TOKEN` (embedded as `https://x-access-token:<t>@…` in git URLs). Payload fields: `action, before, after, pull_request.{number,merged,merge_commit_sha,base.ref,base.sha,base.repo.clone_url,head.ref,head.sha,head.repo.clone_url}` | src/ci/github.rs:11-51, 84-92, 229-235 |
| github flow | Merged (`merged && merge_commit_sha`): clone base branch into `./git-ai-ci-clone`, fetch `pull/<N>/head`, run Merge event. `synchronize`: Sync event (PR rebase). Deletes clone unless `--no-cleanup` | src/ci/github.rs:99-226; src/commands/ci_handlers.rs:73-112 |
| gitlab inputs | `CI_API_V4_URL, CI_PROJECT_ID, CI_COMMIT_SHA, CI_SERVER_URL, CI_PROJECT_PATH`; `GITLAB_TOKEN` (header `PRIVATE-TOKEN`) or `CI_JOB_TOKEN` (`JOB-TOKEN`); `GIT_AI_CI_LOOKBACK_MINUTES` (default 15). Finds the merged MR whose `merge_commit_sha`/`squash_commit_sha` == `CI_COMMIT_SHA` via GitLab REST (no `CI_MERGE_REQUEST_*` vars) | src/ci/gitlab.rs:144-286 |
| Merge-method detection (not an input) | ≥2 parents → `SkippedSimpleMerge` (nothing written; originals keep notes) except fork PRs (copies fork notes). `merge_sha == head_sha` → fast-forward skip. Rebase merge: >1 original commit and first-parent walk count matches → `NonFastForward{old_tip:head, new_tip:merge, onto:base}`, per-commit note mapping via range-diff. Otherwise squash → `SquashMerge`: all source notes shifted/merged into one note on the squash commit | src/ci/ci_context.rs:143-357; src/authorship/rewrite.rs:455-632 |
| Where notes go | `notes_api::write_notes_batch` → git_notes backend: `refs/notes/ai` then `git push origin refs/notes/ai:refs/notes/ai` (non-force, ≤3 attempts). http backend: local notes-db + daemon flush → `POST /worker/notes/upload`; **no git push** | src/authorship/rewrite.rs:693-708; src/git/sync_authorship.rs:330-376; src/git/notes_api.rs:28-39, 528-537 |
| Fetching | Always fetches `refs/notes/ai` from `origin` (git, regardless of backend); on http backend also pulls source notes via `GET /worker/notes/` | src/ci/ci_context.rs:117-124; src/git/notes_api.rs:472-490 |
| Metrics | **None emitted** by ci (rewrite outcome discarded) | src/authorship/rewrite.rs:386-388 |
| Headless use | Yes: `git-ai ci local merge --merge-commit-sha M --base-ref main --head-ref B --head-sha H --base-sha S [--fork-clone-url U] [--skip-fetch…] [--skip-push]` in a clone with remote `origin`; needs no GitHub API/token. Requires head commits present locally. `ci local sync --previous-head-sha … --head-sha … --base-ref …` for PR rebases | src/commands/ci_handlers.rs:184-382 |
| Caveats | `git-ai ci` starts the git-ai daemon (exits 1 if it can't). On http backend the upload is async via daemon flush (3 s loop); completion before a short-lived worker exits is UNVERIFIED — run `git-ai await`/keep daemon alive. Remote name `origin` hard-coded | src/commands/git_ai_handlers.rs:37-72; src/ci/ci_context.rs:122,248,379 |

### F4. Checkpoint line counts

Yes. Event 4 (Checkpoint) is emitted **once per file per checkpoint** with `lines_added`, `lines_deleted`, `lines_added_sloc`, `lines_deleted_sloc` (u32), `kind` ∈ `human|ai_agent|ai_tab|known_human`, `file_path`, `checkpoint_ts` (unix s), plus attrs `session_id`, `external_session_id`, `tool`, `model`, `trace_id`, `repo_url`, `branch`, `base_commit_sha`, `author` — src/daemon/checkpoint.rs:437-477, 210-250; src/authorship/working_log.rs:76-83; checkpoint.rs:387. Counts are the diff of the file's content **since the previous checkpoint state of that file** (src/daemon/checkpoint.rs:43-47, 1148-1169; baseline when there is no prior checkpoint = UNVERIFIED, presumed base commit). "AI lines generated but never committed" ≈ Σ checkpoint `lines_added` where kind ∈ {ai_agent, ai_tab} minus committed `ai_additions` (Committed event pos 5) per session/repo — derivable server-side; the client does not compute it.

### F5. Repo identification

- Metrics: attr pos 1 `repo_url`, normalized by `normalize_repo_url`: accepts https/http/ssh/git and scp-style `user@host:path`; output `https://<host><path>` with credentials, **port**, trailing `/` and `.git` stripped; **case preserved** (no lowercasing) — src/repo_url.rs:6-79. Remote chosen = `origin` if present else first remote — src/git/repository.rs:1478-1493. Absent (key omitted) if no remote / unparsable.
- Notes upload: **confirmed no repo field** (`{entries:[{commit_sha,content}]}`) — src/api/types.rs:121-132. Headers carry no repo either. Server must key notes by commit SHA only (or correlate via metrics `commit_sha` + `repo_url`).
- Logs upload: `repo_url` field exists but the daemon always sends `None` — src/daemon/telemetry_worker.rs:1477-1484, 1313-1314.

### F6. Automatic notes upload / git push

- http backend: every note write (post-commit src/authorship/post_commit.rs:450, amend :856, rewrites src/authorship/rewrite.rs:702, 860, revert src/authorship/rewrite_revert.rs:235) upserts into local notes-db and triggers a daemon flush; the daemon flush loop (every 3 s) uploads ≤50 pending notes per request — src/git/notes_api.rs:517-537; src/daemon/telemetry_worker.rs:30, 1685-1811. **Automatic: yes.** It does **not** push `refs/notes/ai` (src/git/sync_authorship.rs:336-339; src/daemon.rs:1317-1320). Pull/clone/fetch warm the cache with `GET /worker/notes/` for the last 500 commits (src/git/notes_api.rs:383-459; src/daemon.rs:1395-1418).
- git_notes backend: notes go to `refs/notes/ai`; on `git push` the daemon's post-push side effect pushes `refs/notes/ai` to the pushed remote (src/daemon.rs:1310-1340; src/git/sync_authorship.rs:333-376); fetch/pull/clone fetch notes (src/daemon.rs:1395-1418). **Nothing is uploaded over HTTP** for notes in this mode — but the full note text is still uploaded inside metrics (Committed pos 13, RewriteCommitted pos 13).

---

### F7. Which commits get notes and events (verified 2026-10-28, for the spec review)
All VERIFIED in source at the pinned commit unless marked LIKELY.

- **Every normal commit gets a note, including human-only ones.** `git commit` → `CommitCreated` (src/daemon/history.rs:22-31) → daemon.rs:7835-7879 → post_commit, with no working-log or lite-mode check; `write_note` is unconditional (src/authorship/post_commit.rs:448-450). A human-only note has no attestation lines and metadata `{"schema_version":"authorship/3.0.0",…,"prompts":{}}`. Repo allow/exclude lists don't stop notes (they apply to checkpoints and transcript upload only; LIKELY). Commits the daemon didn't trace are picked up from the reflog (`untraced_fixup`).
- **Merge commits get no note** when the merge is clean, locally (`git merge`, `git pull`: only a ref move is seen) or in CI (`ci local merge` → `SkippedSimpleMerge`, ci_context.rs:141-196). A conflicted merge finished with `git commit` gets a note covering only lines attributed in the working log (conflict resolution).
- **Committed (e=1) is not sent for every commit.** It is skipped for: merge commits; "expensive" commits (≥ 1000 hunks, ≥ 6000 added or deleted lines, or ≥ 200 files with additions; post_commit.rs:23-35, 888-893); mock-AI-only commits; and every rewrite (amend, rebase, cherry-pick, `merge --squash`, `ci`). Rewrites would emit RewriteCommitted (e=7), but that flag is off in release builds (rewrite_metrics.rs:16). Human-only commits do get Committed with `tool_model_pairs=["all"]`.
- **Checkpoint line counts are deltas** since the file's previous checkpoint (daemon/checkpoint.rs:459-476, 638-746). An agent rewriting a file five times sums to five times the churn. Committed carries per-tool/model AI counts and the full note, not per-session counts; per-session lines come from the note.
- **Background and cloud agents** are detected only through the environment of the process running git-ai (src/authorship/background_agent.rs:18-95): `CLOUD_AGENT_*`, Codex cloud, `GIT_AI_CLOUD_AGENT=1`, Devin (fill unattributed lines as AI); `CLAUDE_CODE_REMOTE`, Cursor agent (normal hooks). The Claude Code GitHub Action, Copilot coding agent and CI bots are not detected. Author-email bot mapping (agent_detection.rs:16-33) is used only by `git-ai blame` and writes nothing.
- **Updates come from our server.** The CLI checks `GET {api_base_url}/worker/releases` (upgrade.rs:313-314, 423-479) and the daemon auto-updates every 24h unless disabled; official builds auto-update by default (LIKELY). There is no version-pin key; pin by serving one version on the channel. install.sh installs a baked `PINNED_VERSION`, else `GIT_AI_RELEASE_TAG`, else the latest GitHub release (install.sh:53-60, 197-212).
- **`git-ai analyze` sends only `x-api-key`** (analyze/cube.rs:1-7, 84-104), and the CLI calls no endpoint that mints API keys. Login yields OAuth tokens only.

## 1. Common transport rules

### 1.1 URL building

| Client | Join rule | Evidence |
|---|---|---|
| `ApiContext` (notes, metrics, logs, CAS, bundles, `/worker/releases`) | `base.trim_end('/') + '/' + endpoint.trim_start('/')` — path prefix on base preserved (`https://h/api/gitai` → `https://h/api/gitai/worker/...`) | src/api/client.rs:364-375 |
| OAuth | `format!("{base}/worker/oauth/...")` — base **not** trimmed (trailing `/` in `api_base_url` ⇒ `//worker/...`); `API_BASE` for nonce is trimmed | src/auth/client.rs:38-56, 60, 98, 129 |
| Releases sub-files, `/me` | `format!("{base}{endpoint}")`, untrimmed | src/commands/upgrade.rs:358-361, 398-401; src/commands/personal_dashboard.rs:9 |
| Cube | `base.trim_end('/') + "/api/cube/" + path` | src/commands/analyze/cube.rs:75, 81-83 |

Server recommendation: tolerate a doubled slash (`//worker/...`).

### 1.2 Headers by call site

| Call site | User-Agent | X-Distinct-ID | X-API-Key | X-Author-Identity | Authorization: Bearer | Content-Type |
|---|---|---|---|---|---|---|
| `ApiContext::post_json/get` (notes, metrics, logs, CAS, bundles, `GET /worker/releases`) | `git-ai/<version>` | yes | if api_key configured | only if api_key configured (and identity resolvable) | if a valid/refreshable OAuth access token exists | `application/json` on POST |
| OAuth device/token | `git-ai/<version>` | yes | no | no | no | `application/json` |
| Release SHA256SUMS / install script (`ApiContext::http_get`) | `git-ai/<version>` | yes | no | no | no | — |
| Cube `/api/cube/*` | ureq default (UNVERIFIED) | **no** | **yes (`x-api-key`) — the only auth** | no | **never** | `application/json` on POST |

Evidence: src/api/client.rs:250-287, 378-420; src/auth/client.rs:62-63, 100-101; src/commands/upgrade.rs:361, 401; src/commands/analyze/cube.rs:1-7, 86-105.

- **Both** `X-API-Key` and `Authorization` can be present on one request (API key configured *and* logged in). Server must accept either; define precedence (recommend: API key → org identity, Bearer → user identity).
- `X-Author-Identity`: git committer ident `Name <email>` with optional config overlay; bytes outside 0x20–0x7E and `%` are percent-encoded (`%XX`, `%`→`%25`) — src/api/client.rs:134-211. Fallback `"$USER <$USER@$HOSTNAME>"`. Server should percent-decode.
- `X-Distinct-ID`: random UUID per machine/user install (`~/.git-ai/internal/distinct_id`) — src/config.rs:1562-1600.
- No repo, org, or version headers other than the UA.

### 1.3 Transport

- Timeouts: `ApiContext` 30 s global (src/api/client.rs:305); `/worker/releases` 5 s (upgrade.rs:432); OAuth 30 s; cube 120 s.
- HTTP status codes never throw at transport level; each call site interprets them (src/http.rs:16-28, 63-81). Proxy env vars honoured, native TLS + OS trust store.
- Response bodies are read fully; ureq default body-size cap is likely 10 MB (UNVERIFIED) — keep `GET` responses under that.
- Error body shape used everywhere: `{"error": string, "details"?: any}` (src/api/types.rs:75-81).
- **Response schemas are strictly typed** (serde without defaults for required fields). A `200` with a missing required field ⇒ JSON error ⇒ treated as failure. Required fields are marked below.

### 1.4 Auth gating (client skips the call when not authenticated)

| Upload | Skipped when | Evidence |
|---|---|---|
| metrics | neither logged in nor api_key | src/api/metrics.rs:22-24; telemetry_worker.rs:979-990 |
| logs | same as metrics, plus feature flag `daemon_log_upload` off | src/api/logs.rs:12-14; telemetry_worker.rs:1279-1281, 1391-1405 |
| notes (read+write) | backend ≠ http, or neither logged in nor api_key | telemetry_worker.rs:1692-1711; notes_api.rs:561-570 |
| CAS | only when base URL == default `https://usegitai.com` and unauthenticated (custom URLs upload unauthenticated) | telemetry_worker.rs:1847-1856 |
| cube | no api_key → error, no request | cube.rs:66-73 |

---

## 2. OAuth / identity

### 2.1 `POST /worker/oauth/device/code`

- Request body: literally `{}` (no client_id, no scope) — src/auth/client.rs:97-103.
- `200` response (required unless noted) — src/auth/types.rs:44-53:

| Field | Type | Req |
|---|---|---|
| `device_code` | string | yes |
| `user_code` | string | yes |
| `verification_uri` | string | yes |
| `verification_uri_complete` | string | optional (preferred for display/browser open) |
| `expires_in` | u32 (s) | yes |
| `interval` | u32 (s) | yes |

- Any non-200 ⇒ `Server error (<status>): <body>`, login exits 1 (client.rs:105-111; login.rs:20-26).

### 2.2 `POST /worker/oauth/token`

Request bodies (JSON):

| Grant | Body | Evidence |
|---|---|---|
| Device code | `{"grant_type":"urn:ietf:params:oauth:grant-type:device_code","device_code":"…","client_id":"git-ai-cli"}` | client.rs:138-142 |
| Refresh | `{"grant_type":"refresh_token","refresh_token":"…","client_id":"git-ai-cli"}` | client.rs:203-211 |
| Install nonce | `{"grant_type":"install_nonce","install_nonce":"…","client_id":"git-ai-cli"}` | client.rs:214-224 |

`200` response — src/auth/types.rs:55-64 (all required):

| Field | Type |
|---|---|
| `access_token` | string (should be a JWT; see 2.5) |
| `token_type` | string (ignored) |
| `expires_in` | u64 seconds |
| `refresh_token` | string |
| `refresh_expires_in` | u64 seconds |

Error response (non-200): `{"error": string, "error_description"?: string}` (types.rs:66-71).

Device-poll handling (client.rs:123-200): sleep `interval` first, then poll; loop while elapsed < `expires_in`.

| `error` | Client action |
|---|---|
| `authorization_pending` | keep polling |
| `slow_down` | interval += 5 s, keep polling |
| `access_denied` | fail "Authorization was denied" |
| `expired_token` | fail "Device code expired" |
| other | fail with `error_description` or `error` |
| non-JSON body | fail `Server error (<status>)` |

Refresh / nonce: any non-200 ⇒ failure (refresh failure ⇒ request proceeds unauthenticated; nonce failure ⇒ `exit 1`, installer falls back to `git-ai login`).

### 2.3 Token storage & expiry

- Stored JSON: `{access_token, refresh_token, access_token_expires_at, refresh_token_expires_at}` (unix s = now + `expires_in`) — types.rs:6-16; client.rs:86-92.
- Use: access token used while it has > 300 s left; otherwise refresh (in-process mutex) and persist — src/api/client.rs:21-65. If refresh token expired ⇒ no auth header. Comments assume access 1 h, refresh 90 d (types.rs:8-11) — server may choose any values.
- `login`: no-op if a non-expired refresh token exists (login.rs:7-13). `logout`: deletes local credentials only — **no server call** (logout.rs:4-25).

### 2.4 Install-nonce exchange (`git-ai exchange-nonce`)

Env `INSTALL_NONCE` (absent ⇒ exit 0 silently) and `API_BASE` (absent ⇒ exit 1). `POST {API_BASE}/worker/oauth/token` with the `install_nonce` grant; stores credentials. Called by install.sh:273-276 when both env vars are set. Note: tokens are later refreshed against `api_base_url`, not `API_BASE` — the two must match. Evidence: src/commands/exchange_nonce.rs:17-54.

### 2.5 whoami — no user-info endpoint

`git-ai whoami` makes **no HTTP calls**. It decodes the access token as a JWT (base64url payload, no signature check) and reads claims — src/auth/identity.rs:20-56; src/commands/whoami.rs:8-47:

```json
{ "sub": "user id", "email": "…", "name": "…", "personal_org_id": "…",
  "orgs": [ { "org_id": "…", "org_name": "…", "org_slug": "…", "role": "…" } ] }
```

All optional; a non-JWT token works but shows `<unavailable>`. Exit code 1 if neither api_key nor logged-in.

### 2.6 `/me` personal dashboard

`git-ai personal-dashboard` opens `{api_base_url}/me` in the browser. No API call. Server should serve a browser page at `/me` (src/commands/personal_dashboard.rs:4-18).

---

## 3. Metrics — `POST /worker/metrics/upload` (most important)

### 3.1 Envelope

```json
{ "v": 1,
  "events": [ { "t": 1730000000, "e": 4, "v": { "0": 1730000000, "1": "ai_agent", "3": 12 }, "a": { "0": "1.2.3", "24": "s_ab12cd34ef56gh" } } ] }
```

| Key | Type | Meaning | Evidence |
|---|---|---|---|
| `v` (top) | u8 | API version, always `1` | src/metrics/types.rs:8-9, 115-130 |
| `events[].t` | u32 | unix seconds. Usually emit time; SessionEvent/OtelTrace use the transcript event's own timestamp | types.rs:44-54; stream_worker.rs:1132-1170 |
| `events[].e` | u16 | event id (table 3.3) | types.rs:16-28 |
| `events[].v` | object | sparse values: **string keys "0","1",…** → value | types.rs:11-13 |
| `events[].a` | object | sparse EventAttributes (table 3.2) | attrs.rs |

Sparse semantics (src/metrics/pos_encoded.rs:1-33): key **absent** = not set; key present with `null` = explicit null; else value. Integers are JSON numbers; `Vec<…>` are JSON arrays. Server must ignore unknown positions (forward compat) and treat wrong-typed values as not-set (that is what the client's own decoder does, pos_encoded.rs:62-71).

### 3.2 EventAttributes (`a`) — shared by all events (src/metrics/attrs.rs:7-46, 289-345)

| Pos | Name | Type | Notes |
|---|---|---|---|
| 0 | git_ai_version | string | always set (CARGO_PKG_VERSION) |
| 1 | repo_url | string | normalized https URL (F5) |
| 2 | author | string | git ident `Name <email>` (Committed, Checkpoint) |
| 3 | commit_sha | string | Committed/RewriteCommitted |
| 4 | base_commit_sha | string | parent sha; checkpoint base; `"initial"` for root rewrites (rewrite_metrics.rs:364) |
| 5 | branch | string | short HEAD name |
| 6–19 | — | — | unused |
| 20 | tool | string | agent id e.g. `claude`, `cursor`, `codex`, `github-copilot` |
| 21 | model | string | model name (`unknown` possible) |
| 22 | prompt_id | string | **TOMBSTONED**, never written; legacy read only |
| 23 | external_session_id | string | agent-native session id (Claude UUID) |
| 24 | session_id | string | `s_` + 14 hex (F2). Doc says "required" but Committed/Rewrite/InstallHooks/Anomaly omit it; Checkpoint without agent sends `""` (checkpoint.rs:216-223) |
| 25 | trace_id | string | `t_` + 14 random hex, per checkpoint / per transcript event |
| 26 | parent_session_id | string | derived `s_` id of parent (subagents) |
| 27 | external_parent_session_id | string | agent-native parent id |
| 28–29 | — | — | unused |
| 30 | custom_attributes | string | **JSON-encoded** `{"k":"v"}` from config; omitted if empty |
| 31 | pricing_catalog | string | TokenUsage only, e.g. `embedded:1.7.1`, `modelsdev:<hash>` |

### 3.3 Event ids

| e | Name | Emitted from |
|---|---|---|
| 1 | Committed | src/authorship/post_commit.rs:1138-1205 |
| 2 | AgentUsage | src/daemon.rs:1095-1113 (throttled: ≤1 per (tool,session) per 150 s, checkpoint.rs:53) |
| 3 | InstallHooks | src/commands/install_hooks.rs:884-902 |
| 4 | Checkpoint | src/daemon/checkpoint.rs:437-477; attribution_recovery.rs:1904-1932 |
| 5 | SessionEvent | src/daemon/stream_worker.rs:1166-1172 |
| 6 | OtelTrace | src/daemon/stream_worker.rs:1160-1165 (Copilot OTel SQLite spans) |
| 7 | RewriteCommitted | src/daemon/rewrite_metrics.rs:278-293 |
| 8 | DaemonIngestAnomaly | src/daemon.rs:10483-10498 |
| 9 | TokenUsage | src/daemon/token_usage_worker.rs:1330-1375 |

### 3.4 Value position tables

**e=1 Committed** (src/metrics/events.rs:11-67, 261-370). Parallel arrays: index 0 = `"all"` aggregate, index 1+ = one per `tool::model` key (post_commit.rs:1026-1037).

| Pos | Name | Type | Notes |
|---|---|---|---|
| 0 | human_additions | u32 | |
| 1 | git_diff_deleted_lines | u32 | |
| 2 | git_diff_added_lines | u32 | |
| 3 | tool_model_pairs | string[] | `["all","claude::claude-opus-…",…]` |
| 4 | (mixed_additions — removed) | — | never sent |
| 5 | ai_additions | u32[] | parallel to pos 3 |
| 6 | ai_accepted | u32[] | parallel to pos 3 |
| 7, 8, 9 | removed | — | never sent |
| 10 | first_checkpoint_ts | u64 \| null | unix s of first checkpoint |
| 11 | commit_subject | string \| null | |
| 12 | commit_body | string \| null | null if empty |
| 13 | authorship_note | string | full serialized note (authorship/3.0.0) |
| 14 | hunks | string \| null | JSON array of `{commit_sha, content_hash, hunk_kind:"addition"\|"deletion", original_commit_sha?, start_line, end_line, file_path, prompt_id?, session_id?, human_id?}` (src/commands/diff.rs:140-156) |
| 15 | author_ts | u64 \| null | git `%at` |
| 16 | commit_ts | u64 \| null | git `%ct` |
| 17 | patch_id | string \| null | `git patch-id --stable` |
| 18 | commit_source | string \| null | null for traced commits; `"untraced_fixup"` otherwise |

Not emitted when the only tools are `mock_ai` (post_commit.rs:1008-1015).

**e=2 AgentUsage** — values `{}` (empty). Attrs: session_id, tool, model, external_session_id, custom_attributes, repo_url, branch (checkpoint.rs:191-217).

**e=3 InstallHooks** (events.rs:703-724). Attrs: only git_ai_version.

| Pos | Name | Type |
|---|---|---|
| 0 | tool_id | string (e.g. `cursor`, `vscode`) |
| 1 | status | string: `not_found`\|`installed`\|`already_installed`\|`failed` |
| 2 | message | string \| null |

**e=4 Checkpoint** (events.rs:801-846). One event per file.

| Pos | Name | Type | Notes |
|---|---|---|---|
| 0 | checkpoint_ts | u64 | unix seconds |
| 1 | kind | string | `human`\|`ai_agent`\|`ai_tab`\|`known_human` |
| 2 | file_path | string | repo-relative |
| 3 | lines_added | u32 | since previous checkpoint of this file |
| 4 | lines_deleted | u32 | |
| 5 | lines_added_sloc | u32 | |
| 6 | lines_deleted_sloc | u32 | |
| 7 | external_tool_use_id | string \| null | agent tool_use id |
| 8 | edit_kind | string \| null | `file_edit`\|`bash` |
| 9 | checkpoint_type | string \| null | e.g. `recovered_bash` |
| 10 | attribution_recovery_metadata | string \| null | JSON string |

**e=5 SessionEvent** (events.rs:1905-1960). Raw transcript line (secrets redacted, stream_worker.rs:1158).

| Pos | Name | Type | Notes |
|---|---|---|---|
| 0 | raw_json | **any JSON value** (object), always present | Claude: one `.jsonl` line |
| 1 | external_event_id | string, omitted if none | Claude `uuid` |
| 2 | external_parent_event_id | string, omitted if none | Claude `parentUuid` |
| 3 | external_tool_use_id | string, omitted if none | Claude tool_use/tool_result id (streams/agents/claude.rs:239-265) |

Attrs: session_id, tool, external_session_id, external_parent_session_id, parent_session_id, repo_url, trace_id (per event). Idempotency: the client may re-send events (re-ingest, `reingest_metrics`, events.rs `from_values_with_timestamp`) — dedupe on (session_id, external_event_id) where present (recommendation).

**e=6 OtelTrace** (events.rs:2041-2100) — identical layout to e=5; pos 0 = OTel span JSON. Dropped client-side if no session id extractable.

**e=7 RewriteCommitted** (events.rs:385-421, 559-650). Positions 0–14 aligned with Committed.

| Pos | Name | Type | Notes |
|---|---|---|---|
| 0 | human_additions | u32 | |
| 1 | git_diff_deleted_lines | u32 | |
| 2 | git_diff_added_lines | u32 | |
| 3 | tool_model_pairs | string[] | |
| 5 | ai_additions | u32[] | |
| 6 | ai_accepted | u32[] | |
| 11 | commit_subject | null | always null currently (rewrite_metrics.rs:289) |
| 12 | commit_body | null | always null |
| 13 | authorship_note | string | |
| 14 | hunks | null | always null |
| 15 | operation_kind | string | `rebase`\|`squash_merge`\|`cherry_pick`\|`cherry_pick_no_commit`\|`amend`\|`revert`\|`update_ref`\|`non_fast_forward` (rewrite.rs:52-63) |
| 16 | original_commit_shas | string[] | pre-rewrite SHAs |

Note: pos 15/16 **differ in meaning** from Committed pos 15/16 (author_ts/commit_ts) — dispatch on `e`. Attrs: commit_sha (new), base_commit_sha, branch, repo_url, custom_attributes.

**e=8 DaemonIngestAnomaly** (events.rs:1070-1095). Deltas since last report; attrs only git_ai_version.

| Pos | Name | Type |
|---|---|---|
| 0 | trace_payloads_dropped_queue_full | u64 |
| 1 | trace_connections_dropped | u64 |
| 2 | telemetry_metric_batches_dropped | u64 |
| 3 | checkpoints_dropped | u64 |

**e=9 TokenUsage** (events.rs:2390-2460; token_usage_worker.rs:1290-1375)

| Pos | Name | Type | Notes |
|---|---|---|---|
| 0 | bucket_ts | u64 | 5-min UTC bucket start (`ts - ts % 300`, token_usage/types.rs:6-10) |
| 1 | input_tokens | u64 | |
| 2 | output_tokens | u64 | |
| 3 | cache_read_tokens | u64 | |
| 4 | cache_write_tokens | u64 | |
| 5 | total_tokens | u64 | |
| 6 | reasoning_output_tokens | u64 | unset when agent reports none |
| 7 | est_cost_micro_usd | u64 | 1e-6 USD |
| 8 | credits | f64 | reserved, unset |
| 9 | message_count | u32 | |
| 10 | emitted_seq | u64 | strictly increasing per bucket; floored to wall-clock seconds |
| 11 | speed | u32 | 0 standard, 1 fast — **part of the key** |
| 12 | speed_inferred | u32 | 0/1 |
| 13 | cache_write_1h_tokens | u64 | subset of pos 4 |
| 14 | long_context_input_tokens | u64 | subsets of totals |
| 15 | long_context_output_tokens | u64 | |
| 16 | long_context_cache_read_tokens | u64 | |
| 17 | long_context_cache_write_tokens | u64 | |
| 18 | long_context_cache_write_1h_tokens | u64 | |
| 19 | transcript_cost_micro_usd | u64 | portion of cost from transcript `costUSD` |

**Upsert semantics (server MUST implement)** — events.rs:2413-2425: one logical row per **(session_id [attr 24], model [attr 21], speed [pos 11], bucket_ts [pos 0])**; keep the row with the **highest `emitted_seq`**; replace all values (including corrections downward and drops to zero). Do not sum re-emissions. Attrs: session_id, tool, model, external_session_id, parent ids, repo_url, pricing_catalog, custom_attributes.

### 3.5 Responses and status handling

`200` body (required): `{"errors":[{"index":<usize>,"error":"<msg>"}]}` — `errors` is **required** (use `[]`) — src/api/metrics.rs:57-71.

| Server reply | Client behaviour | Evidence |
|---|---|---|
| 200, `errors: []` | all rows marked delivered | telemetry_worker.rs:1229-1250 |
| 200, `errors` with indices | listed rows → **permanently undeliverable**; others delivered | same; metrics.rs:85-92 |
| 200 with any `index >= batch length` | whole batch → failed/retry | metrics.rs:74-83; telemetry_worker.rs:1213-1222 |
| 200 with unparsable/missing `errors` | whole batch → failed/retry | metrics.rs:177-181 |
| 400 / 401 / 500 / other / network | whole batch → failed/retry; stops this flush cycle | metrics.rs:183-210; telemetry_worker.rs:1198-1211 |

Retry (row level, durable SQLite) — src/metrics/db.rs:24, 30-36, 674-705: next retry after 300 s, 1800 s, 7200 s, 21600 s, 43200 s, then 86400 s; **max 6 attempts**, then the row is never retried. (The `upload_metrics_with_retry` helper with a single 60 s retry is used only by the `flush-metrics-db` command, flush_metrics_db.rs:10, 87.)

Batching / pacing — telemetry_worker.rs:30, 1103-1160; observability/mod.rs:9; api/metrics.rs:12-55:
- Max **1000 events per request** (awaited flush); background drain uses **250** per request, ≤16 requests per 3 s cycle; ≥500 ms between request starts (process-wide).
- Upload also filtered: SessionEvent and TokenUsage dropped client-side for repos excluded by config (telemetry_worker.rs:1257-1270).
- Server should treat the endpoint as idempotent-ish: retries resend identical events (no event id in the envelope).

---

## 4. Logs — `POST /worker/logs/upload`

Sent by the daemon (feature flag `daemon_log_upload`, default on) with standard `ApiContext` headers. Request (src/api/types.rs:166-261; telemetry_worker.rs:1464-1491):

```json
{ "version": 1, "git_ai_version": "1.2.3", "daemon_id": "<uuid per daemon run>", "install_id": "<distinct_id>",
  "events": [ { "id": "<uuid>", "kind": "log"|"heartbeat", "timestamp": "<RFC3339>", "level": "trace"|"debug"|"info"|"warn"|"error",
                "target": "git_ai::daemon", "message": "alive", "fields": { "k": "string|number|bool|null" },
                "repo_url": null, "git_ai_version": null } ] }
```

| Field | Req | Notes |
|---|---|---|
| `version` | yes | `1` |
| `git_ai_version`, `daemon_id`, `install_id`, `repo_url` | optional (omitted when None; `repo_url` always omitted) | |
| `events[].kind/timestamp/level` | yes | |
| `events[].id/target/repo_url/git_ai_version` | optional | |
| `events[].message` | default `""` | |
| `events[].fields` | omitted if empty; values are flat primitives | heartbeat always has `uptime_seconds`, `os`, `arch` (telemetry_worker.rs:1289-1317) |

- ≤1000 events per request; in-memory buffer cap 5000; heartbeat every 15 min (telemetry_worker.rs:31-33).
- `200` response (required fields `accepted`:usize, `dropped`:usize, `enqueued`:bool; optional `errors:[{index:usize|null, error}]`) — types.rs:263-278. Non-200 (400/401/500/other) ⇒ failure; failed events are re-queued in memory (best effort, lost on restart) — telemetry_worker.rs:176-181, 1464-1491.

---

## 5. Notes — see `reference/notes-backend-spec.md`

### 5.1 Discrepancies between the spec and the actual client

| # | Spec says | Client actually does | Evidence |
|---|---|---|---|
| 1 | 400 on upload = permanent failure; other non-200 retried | **Every** error (400, 401, 5xx, network, bad JSON) is retried identically: backoff `now + 2^(attempts+1)·5 s` (10, 20, 40, 80, 160 s), max 6 attempts, then stuck until the note content changes (upsert resets attempts) | src/api/notes.rs:34-48; telemetry_worker.rs:1786-1798; src/notes/db.rs:233-251, 320-343, 441-455 |
| 2 | partial failure allowed | If `failure_count > 0` the **whole batch** is marked failed and retried (server does not identify failed entries) | telemetry_worker.rs:1773-1792 |
| 3 | "client always sends one of" X-API-Key / Bearer | Client may send **both**, plus `X-Author-Identity` (with api key), `User-Agent`, `X-Distinct-ID` | src/api/client.rs:378-420 |
| 4 | — | Upload batch size **50**; reads chunked at **100**; reads always use path `/worker/notes/?commits=` (trailing slash) | telemetry_worker.rs:1714-1716; notes_api.rs:573 |
| 5 | Base URL = configured base | Base = `notes_backend.backend_url` (defaults to `api_base_url`) — notes may live on a different host than metrics | src/config.rs:1334-1342; telemetry_worker.rs:1698-1706 |
| 6 | `200` upload body `{success_count, failure_count}` | Both fields **required** by the client parser; missing ⇒ treated as error and retried | src/api/types.rs:134-139 |
| 7 | GET 401/5xx error | Client logs at debug and treats as cache miss (falls back to local `refs/notes/ai`) | notes_api.rs:575-591, 57-94 |
| 8 | SHAs "normalized to a single case" | Client validates hex only on **reads**; upload SHAs are not validated client-side (they come from git, lowercase in practice — UNVERIFIED for all paths) | src/api/notes.rs:61-70 |
| 9 | — | `200` GET response must be `{"notes":{…}}` (required) | types.rs:141-145 |
| 10 | — | Cache warming on pull/clone/fetch reads up to 500 SHAs (5 × 100) per event; expect read traffic ≫ write traffic | notes_api.rs:383-459 |

Other notes callers: `git-ai notes migrate` uploads existing git notes in chunks of 50 (src/commands/notes_migrate.rs:164-178); `git-ai fetch-notes` warms cache on http backend (src/commands/fetch_notes.rs:95-110).

---

## 6. CAS — `POST /worker/cas/upload`, `GET /worker/cas/?hashes=`

**Status: dormant at this commit.** No production code enqueues CAS objects or calls `read_ca_prompt_store`: `enqueue_cas_object` is called only from tests; `SubmitCas` control requests are handled (src/daemon.rs:8610-8614) but nothing sends them; `messages_url` in prompt records is always `None`. Implement for compatibility with other CLI versions; low priority.

Upload request (src/api/types.rs:83-96; telemetry_worker.rs:1847-1907):

```json
{ "objects": [ { "hash": "<64 lowercase hex>", "content": <any JSON>, "metadata": { "k": "v" } } ] }
```

- `hash` = SHA-256 hex of the **RFC 8785 (JCS) canonical JSON** of `content` (src/authorship/internal_db.rs:320-358). Server should recompute and verify.
- `metadata`: string→string map; omitted when empty. Keys: none produced at this commit (UNVERIFIED).
- Intended content type: `CasMessagesObject` = `{"messages":[<transcript Message>…]}` (types.rs:115-119).
- ≤50 objects per request.
- `200` response (required: `results[]{hash, status:"ok"|"error", error?}`, `success_count`, `failure_count`) — types.rs:98-113. Client deletes **all** objects in the chunk on any 200 regardless of per-item status; 400/500/other ⇒ logged, kept in memory buffer (best effort).

Read: `GET /worker/cas/?hashes=<h1>,<h2>` (hex-validated, ≤100 per call per doc comment). `200` → `{"results":[{"hash","status","content"?,"error"?}],"success_count","failure_count"}`; `404` ⇒ all missing (empty result); other ⇒ error — src/api/cas.rs:60-111; types.rs:147-164.

---

## 7. Bundles — `POST /api/bundles`

**Status: dormant** (no caller of `create_bundle` in src at this commit). Contract — src/api/bundle.rs:20-65; src/api/types.rs:6-73:

```json
{ "title": "min 1 char",
  "data": { "prompts": { "<prompt/session hash>": <PromptRecord per authorship standard> },
            "files": { "<path>": { "annotations": { "<hash>": [[1,5], 10] }, "diff": "<git diff>", "base_content": "<text>" } } } }
```

`files` omitted when empty. `200` → `{"success": bool, "id": string, "url": string}` (all required). `400`/`500` ⇒ error using `error` field; other ⇒ "Unexpected status".

---

## 8. Cube (analytics) — `/api/cube/load`, `/api/cube/meta`

Evidence: src/commands/analyze/cube.rs, mod.rs, sessions.rs.

| Endpoint | Method | Body | Auth |
|---|---|---|---|
| `{base}/api/cube/load` | POST | `{"query": <Cube.js query>}` | **only `x-api-key`** (+ `Content-Type`) |
| `{base}/api/cube/meta` | GET | — | only `x-api-key` |

- Org scoping derived from the API key; no org id sent. Help text says key needs `organization:admin:read` (cube.rs:16-17, 46).
- Query rules (cube.rs:197-264): keys emitted only when set; `timeDimensions` single element `{dimension, granularity?, dateRange?}`; `dateRange` string (e.g. `"last 30 days"`) or 2-element array; `order` is an **array of `[member,"asc"|"desc"]` pairs**; `limit`/`offset` numbers; `filters` Cube filter objects (`{member, operator:"equals", values:[…]}`, values may include `""`).
- Response parsing (cube.rs:107-169): reads top-level **`data`** array of flat row objects keyed `"<cube>.<member>"` (numbers may be strings; times RFC3339 or `YYYY-MM-DD HH:MM:SS.fff`). `{results:[…]}` NOT supported. Any `"error"` string field (any status) ⇒ hard failure — **no "Continue wait" polling**: server must block until results are ready (≤120 s timeout). 401/403 get friendly messages; empty 2xx body ⇒ 0 rows.
- `/api/cube/meta`: pretty-printed verbatim by `git-ai analyze docs`; no field read. Return standard Cube meta `{cubes:[{name,measures[],dimensions[]}]}` (shape UNVERIFIED beyond help text).

Members required by `git-ai analyze sessions` (sessions.rs:298-359, 646-701, 916-1075):

| Cube | Dimensions | Measures |
|---|---|---|
| `public_v1_sessions` | session_id, user_id, agent, repo_url, parent_session_id, child_session_count, session_start_time (time), session_end_time | total_generated_lines, total_deleted_lines, net_generated_lines, total_generated_sloc, total_committed_lines, total_pr_opened_lines, total_merged_lines, total_production_lines, total_checkpoints, total_events, total_usage_minutes |
| `public_v1_token_usage` | session_id | total_input_tokens, total_output_tokens, total_cache_read_tokens, total_cache_creation_tokens, total_reasoning_tokens, total_cost |
| `public_v1_session_models` | session_id, model | event_count |
| `public_v1_pr_sessions` | session_id, repo_url, pr_number (int-parsable), agent, model_raw | total_ai_lines |
| `public_v1_normalized_events` | session_id (filter), event_kind, tool, tool_kind, model, target, text, summary, tool_input, tool_output, event_time, output_seq | — |

Also referenced in help text (used via `analyze query`): `public_v1_user_status.{user_id,author_email}`, `public_v1_pull_requests.{ai_assisted_pull_requests,pull_requests,opened_time}`, `public_v1_production_hunks`, `public_v1_ai_checkpoint_events`, `public_v1_repos` (mod.rs:238-298).

`sessions pull` pages with `limit=min(50,remaining)`/`offset`, default order `[["public_v1_sessions.session_start_time","desc"]]`, default filter `parent_session_id equals [""]` (top-level sessions), stops when a page is short; 3 enrichment queries per page (failures are warnings). `sessions next` fetches the transcript (`limit` default 2000, ordered by `event_time`, `output_seq`). `stats`/`reset`/`exec` are local-only.

---

## 9. Releases / self-upgrade — `/worker/releases`

Evidence: src/commands/upgrade.rs:80-126, 276-282, 313-480, 676-800.

| Call | Method / URL | Headers | Expected |
|---|---|---|---|
| Channel list | `GET {base}/worker/releases` (ApiContext, 5 s) | standard (incl. auth if present) | `{"channels": {"latest": {"version":"v1.2.3","checksum":"<sha256 hex>"}, "next": {…}, "enterprise-latest": {…}, "enterprise-next": {…}}}`. Status code not checked — body must parse |
| Checksums | `GET {base}/worker/releases/{channel}/download/SHA256SUMS` | UA + X-Distinct-ID only | 200; SHA-256 of this file's bytes must equal `channels[channel].checksum`; lines `<hash>␣␣<filename>` |
| Installer | `GET {base}/worker/releases/{channel}/download/install.sh` (Windows: `install.ps1`) | UA + X-Distinct-ID only | 200; SHA-256 must match its SHA256SUMS line |

- `version` tag → semver by stripping `enterprise-` and `v` and anything after `-`/`+` (upgrade.rs:276-282).
- Script run as `bash <script>` with env `GIT_AI_RELEASE_TAG=<version>` (+ `GIT_AI_DAEMON_UPGRADE=1` / `GIT_AI_RESTART_DAEMON_AFTER_INSTALL=1` for background upgrades). The stock install.sh downloads binaries from GitHub releases (`https://github.com/${REPO}/releases/...`, REPO default `git-ai-project/git-ai`, install.sh:53-60, 199-212) — a server can serve its own script.
- Background check at most every 24 h, only when version checks are enabled (disabled by default in non-OSS builds).

---

## 10. Other outbound calls (not our server unless configured)

| Call | Destination | Evidence |
|---|---|---|
| Sentry (enterprise DSN / OSS DSN) | `{scheme}://{host}/api/{project}/store/` with `X-Sentry-Auth` | telemetry_worker.rs:1494-1540, 1912-1950 |
| PostHog | `POSTHOG_HOST` (default `https://us.i.posthog.com`) `/capture/` — only if built/configured with `POSTHOG_API_KEY` and OSS telemetry enabled | telemetry_worker.rs:1522-1536, 1659 |
| GitLab REST (ci only) | `{CI_API_V4_URL}/projects/...` | src/ci/gitlab.rs:82-310 |

Grep for `/worker/`, `/api/`, `build_url`, `post_json`, `http_get`, `http_post` finds no other server endpoints at this commit.

---

## 11. Endpoint summary (server checklist)

| # | Method & path | Priority | Auth accepted | Section |
|---|---|---|---|---|
| 1 | POST `/worker/oauth/device/code` | P1 | none | 2.1 |
| 2 | POST `/worker/oauth/token` (device_code, refresh_token, install_nonce) | P1 | none (body creds) | 2.2 |
| 3 | GET `/me` (browser page) | P2 | browser session | 2.6 |
| 4 | POST `/worker/metrics/upload` | **P0** | X-API-Key and/or Bearer | 3 |
| 5 | POST `/worker/notes/upload` | **P0** | X-API-Key and/or Bearer | 5 |
| 6 | GET `/worker/notes/?commits=` | **P0** | X-API-Key and/or Bearer | 5 |
| 7 | POST `/worker/logs/upload` | P2 | X-API-Key and/or Bearer | 4 |
| 8 | POST `/api/cube/load`, GET `/api/cube/meta` | P1 | **x-api-key only** | 8 |
| 9 | GET `/worker/releases`, `/worker/releases/{ch}/download/{SHA256SUMS,install.sh,install.ps1}` | **P1, MVP (D50)**: serve only the pinned version | none required | 9 |
| 10 | POST `/worker/cas/upload`, GET `/worker/cas/?hashes=` | P3 (dormant) | X-API-Key and/or Bearer; CAS uploads may arrive **unauthenticated** on custom base URLs | 6 |
| 11 | POST `/api/bundles` | P3 (dormant) | X-API-Key and/or Bearer | 7 |

Server-side musts: accept optional `//` after base; percent-decode `X-Author-Identity`; always return the required JSON fields listed above on `200`; return `401` with `{"error":…}` for bad credentials (client retries with backoff — it will not stop sending).

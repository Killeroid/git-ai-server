# T09 — E2E harness (pytest), mock GitHub, pinned git-ai binary, fake agent

> Incorporates 09 §10 amendments: A4, B3, F4, G21, G34, G35, G36, G38, G39, G43, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M0 |
| Wave | 4 |
| Size | L |
| Depends on | T02, T08 |
| Blocks | T18, T20, T44 |
| Implements | OPS-020 (partly: the mocks and the guard), CMP-001 (partly: every CLI-facing e2e test runs the pinned `git-ai` binary through this harness), CMP-006 (partly: the e2e containers trust the mkcert CA), CMP-011 (partly: `E2E_CLIENT_GITAI_BIN` and the `contract` marker), CMP-013 (partly: harness tests reproduce "every commit gets a note" and the AI note from a Claude-style session), NFR-023 (partly: the harness that runs the pinned, unmodified CLI), OPS-003 (partly: the e2e suite that CI gates on) |
| Branch | `task/T09-e2e-harness` |

**Goal:** A reusable end-to-end harness where the stock, unmodified git-ai CLI (pinned commit, release build) talks to our stack exactly as on a developer laptop, with fixtures for simulated developers, GitHub-like bare remotes, a fake coding agent, signed webhooks, a mock GitHub API, a controllable server clock and database helpers.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:e2e -- -k T09` passes on a clean machine after `task certs` (the login test may skip until T10/T11 merge), and no `git-ai` process is left running afterwards.

## Goal
A reusable end-to-end test harness where the **stock, unmodified git-ai CLI** (pinned commit, release build) talks to our stack exactly as on a developer laptop (06 ground rule 1). It provides: a test-runner container with the CLI, Python 3.12 and uv; pytest fixtures for simulated developers with isolated homes; bare git remotes that look like GitHub repos to git-ai; a fake coding agent that drives `git-ai checkpoint` the way Claude Code's hooks do; a signed GitHub webhook sender; a mock GitHub REST/GraphQL API; a controllable server clock (api and worker); and helpers to query Postgres and ClickHouse. It also lets the weekly drift job swap only the client binary (`E2E_CLIENT_GITAI_BIN`) and select wire-contract tests with the `contract` marker (09 §10 F4). Later tasks only add `test_<TASKID>_*.py` files and mock route files.

## Read first
- SPECS.md §9 (CMP-001, CMP-006, CMP-011, CMP-013), §24 PLT-010 (test clock), §4 IDN-011 (dev login).
- `docs/09-build-contracts.md` §1, §8 (testing conventions, fixture names, mock GitHub format), §7 (env vars), §4.2 (routes the fixtures call), §10 B3, F4.
- `docs/06-implementation-plan.md` "Ground rules" 1 and "Test strategy".
- `docs/05-client-api-contract.md` §0 F1 (config file, precedence), §2.4 (install-nonce exchange), §0 F7 (every commit gets a note; clean merge commits don't).
- `docs/tasks/T02-dev-stack.md` (services `e2e-runner` and `mock-github`, mounts, env files).

## Context
### How git-ai runs in a developer's environment (what the harness reproduces)
- Config file `~/.git-ai/config.json`; keys used here: `api_base_url`, `notes_backend: {"kind": "http"|"git_notes"}`, `disable_version_checks`, `disable_auto_updates` (05 §0 F1). The file value of `api_base_url` wins over the env var.
- `git-ai install-hooks` writes git's global `trace2.eventTarget` into `~/.gitconfig` (pointing at the git-ai daemon) and (re)starts the daemon (upstream `src/commands/install_hooks.rs:258-304`). The daemon sees every git command through trace2 and writes a note after each commit. Daemon subcommands: `git-ai bg …` (`src/commands/git_ai_handlers.rs:103`).
- Login without a browser: `POST /v1/install-nonce` (session, T11) returns a nonce; `INSTALL_NONCE=<nonce> API_BASE=<base> git-ai exchange-nonce` stores tokens (05 §2.4). `git-ai whoami` decodes the token locally.
- git-ai takes `repo_url` from the **raw** `remote.origin.url` in git config (it reads the config file, `src/git/repository.rs:1280-1297`; it does not apply `insteadOf`). So a clone whose origin is `https://github.com/acme/alpha.git` reports `repo_url = https://github.com/acme/alpha`, while a global `url."file:///remotes/".insteadOf = https://github.com/` makes real git traffic go to the bare repo in `/remotes`. That is how test repos look like GitHub repos.
- Claude Code hook payload for `git-ai checkpoint claude --hook-input <json>` (upstream `src/commands/checkpoint_agent/presets/claude.rs:35-130`): required `cwd`, `transcript_path`; optional `session_id` (else the transcript file stem), `hook_event_name` (`PreToolUse` or `PostToolUse`), `tool_name` (for example `Edit`, `Write`; `Bash` is a different flow), `tool_input.file_path`, `tool_use_id`. The model is read from the transcript JSONL file (assistant lines carry `message.model`). git-ai's session key becomes `"s_" + sha256("claude:<session_id>")[0..14]`.
- After `git commit`, the note is written asynchronously by the daemon. With `notes_backend=http`, it is then uploaded within ~3 s; with `git_notes`, it is in `refs/notes/ai` locally.

### Where things run
- Tests run **inside** the `e2e-runner` container (T02): repo mounted at `/work`, `/remotes` shared with the worker, `/certs/rootCA.pem`, `/fixtures` (= `tests/fixtures`), env from `deploy/compose/.env.test` (so `GITHUB_WEBHOOK_SECRET`, `DATABASE_URL`, `CLICKHOUSE_*` are available), `UV_PROJECT_ENVIRONMENT=/opt/venv`.
- Public URL: `https://gitai.localtest.me` (Caddy's network alias). Mock GitHub: `http://mock-github:8080`. ClickHouse HTTP: `http://clickhouse:8123`. Postgres: `postgres:5432`.
- `task test:e2e -- -k T09` runs only tests whose names contain `T09` (pytest `-k` matching is case-insensitive). `task test:e2e -- -m contract` runs only wire-contract tests.

### Test clock
`POST /v1/test/clock` (T08) sets the api's clock and stores the value in Postgres; the worker (T05) reads it before every claim. So after `clock.set(t)` returns, every job the worker claims from then on sees `t`. Tests never need to sleep after setting the clock.

### Client binary override (09 §10 F4)
If the runner's environment has `E2E_CLIENT_GITAI_BIN` set (a path visible inside the `e2e-runner` container, for example under `/work`), every `DevUser` runs that binary as `git-ai` instead of `/usr/local/bin/git-ai`. The server side (worker, api) keeps the pinned build. T44's drift job uses this to run the `contract` tests with upstream HEAD.

**Multiple orgs (09 §10 G34, D63).** `conftest.py` gains fixture `org(slug, entra_groups=…, directory_source="entra", settings={})` that inserts an extra org, its `org_entra_groups` rows and its per-org `job_schedules` rows directly with SQL through `pg_query` (test only, 09 §10 G36 item 19, so I1 and I2 don't need T47) and returns `{id, slug}`; `dev_user` gains `orgs=[…]`, `home=`, `platform_role=` and `pending_org=` arguments passed to `POST /auth/dev-login` (09 §10 G36 item 3). People and emails are deployment-wide, so every test uses unique emails. Every fixture that returns data scopes it to an org (default: the default org).

**Onboarding without directory sync (09 §10 G35, D64).** `tests/mock-entra/` (not `mock-github`, 09 §10 G38 item 3) serves a generic OIDC provider under `/oidc` (discovery, JWKS, `/authorize` that auto-approves the `login_hint` user and redirects with a code, `/token` issuing an RS256 ID token with `email` and `email_verified`); conftest gains fixtures `mailbox` (reads Mailpit's API `GET /api/v1/messages`, returns the latest message for an address, and `code_for(email)`) and `oidc_login(email)` (drives the mock flow and returns a session). Don't remove `dev_user`.

**Local and Azure-free testing (09 §10 G38, D66).** Split the Entra and Graph mock out of `tests/mock-github/` into `tests/mock-entra/` (OIDC v2.0 discovery, authorize that auto-approves the `login_hint` user, token, JWKS; Graph users, groups, members, owners, and `accountEnabled`), and keep the generic OIDC mock there too. Add `tools/otlp-replay/replay.py` (stdlib plus `httpx`; replays `tests/fixtures/otel/*.jsonl` through `/v1/otlp/*` with timestamps shifted to now, `--token`, `--speed`). Add the guard test `tests/e2e/test_T09_no_real_egress.py` (G38 item 4). Implements OPS-020 (partly: the mocks and the guard).

**Build feedback (09 §10 G43 item 8).** The `stack` fixture takes the base URL from `E2E_BASE_URL` (default `https://gitai.localtest.me`), so `task test:e2e:waf` can route every request through the WAF at `https://waf:8443`.

## You own
- `tests/e2e/Dockerfile`, `tests/e2e/entrypoint.sh`, `tests/e2e/pytest.ini`, `tests/e2e/conftest.py`, `tests/e2e/lib/**`, `tests/e2e/data/**`, `tests/e2e/README.md`, `tests/e2e/test_T09_harness.py`
- `tests/mock-github/**` (app, Dockerfile, the initial route files)
- `tests/mock-entra/**` (Entra v2.0 OIDC, the generic `/oidc` provider and Microsoft Graph; 09 §10 G38 item 3)
- `tools/otlp-replay/**` (`replay.py`, README; 09 §10 G38 item 3)
- `tests/e2e/test_T09_no_real_egress.py` (09 §10 G38 item 4)
- The conftest fixtures `org` (with teardown that deletes the org, 09 §10 G39 item 8), `mailbox` and `oidc_login` (09 §10 G35, G36 item 19)
- Nothing in `deploy/compose/compose.yaml`: T02 already passes `E2E_CLIENT_GITAI_BIN` through to `e2e-runner` (09 §10 G21).
- After this task: `tests/e2e/` is add-only for `test_<TASKID>_*.py`; `tests/mock-github/routes/` is add-only for route files.

## Interfaces you provide
### Fixtures (`tests/e2e/conftest.py`; names fixed by 09 §8.2)
| Fixture (scope) | Returns / does |
|---|---|
| `stack` (session) | `Stack` with `.base_url`, `.client` (`httpx.Client(verify="/certs/rootCA.pem", timeout=30)`), `.get/.post(path, **kw)`, `.wait_ready(timeout=180)` (polls `/readyz`), `.session(email, role="member", teams=(), name=None, parent_teams=None)` → `WebSession`, `.admin` (cached `WebSession` for `admin@acme.test`, role admin) |
| `dev_user` (function, factory) | `dev_user(email, role="member", teams=(), login=True, notes_backend="http") -> DevUser` (see below). Stops every daemon it started at teardown. |
| `bare_remote` (function, factory) | `bare_remote(full_name) -> Remote` with `.path` (`/remotes/<full_name>.git`), `.github_url` (`https://github.com/<full_name>.git`), `.log(ref="main")` (list of SHAs). Creates an empty bare repo (initial branch `main`); removed at teardown. |
| `fake_agent` (function, factory) | `fake_agent(dev, repo_dir, session_id=None, model="claude-sonnet-4-5") -> FakeAgent` |
| `github_webhook` (function) | `github_webhook(event, payload_file, patch=None, delivery_id=None) -> httpx.Response`: loads `/fixtures/github/<event>/<payload_file>`, deep-merges `patch`, signs, posts to `/hooks/github` |
| `mock_github` (function) | `MockGithub` with `.add_route(method, path, body, status=200, headers=None, query=None, body_contains=None)`, `.requests()`, `.clear()`; runtime routes and the request log are reset after each test |
| `clock` (function) | `Clock` with `.set(datetime)`, `.advance(timedelta)`, `.now()` (`GET /v1/test/clock`), `.reset()` (`POST {"now": null}`); reset to real time after each test |
| `wait_for` (function) | `wait_for(predicate, timeout=30, interval=0.5, message="")`: returns the first truthy value of `predicate()`, else fails with `message` |
| `ch_query` (function) | `ch_query(sql, params=None) -> list[dict]` (ClickHouse HTTP, `FORMAT JSONEachRow`, parameters as `{name:Type}` query params) |
| `pg_query` (function) | `pg_query(sql, params=None) -> list[dict]` (psycopg, autocommit) |

`WebSession`: `.email`, `.person_id` (from `GET /v1/session`), `.get/.post/.put/.delete(path, **kw)` with the session cookie and `X-Requested-With: gitai-web` on mutating requests.

**Dev login contract** used by `stack.session` (implemented by T10, 09 §10 B3): `POST /auth/dev-login` with JSON `{"email": str, "name": str?, "role": "member"|"manager"|"admin"?, "teams": [str]?, "parent_teams": {team: parent_team}?, "orgs": [{"slug", "role", "teams"?, "manages"?}]?, "home": str?, "platform_role": str?, "pending_org": str?}` (09 §10 G36 item 3; `role`, `teams` and `parent_teams` apply to the default org when `orgs` is absent; optional fields omitted when `None`) → 200 with `SessionInfo` and `Set-Cookie: gitai_session=…`. If it returns 501 (T08 stub) or 404 (`DEV_AUTH` off), `stack.session` calls `pytest.skip("dev-login not available (T10 not merged or DEV_AUTH off)")`.

`DevUser` (`tests/e2e/lib/dev.py`):
| Member | Behaviour |
|---|---|
| `.email`, `.home` (`Path`), `.env` (dict), `.session` (`WebSession` or `None` when `login=False`) | |
| `.run(cmd: list[str], cwd, check=True, input=None) -> CompletedProcess` | runs with `.env` (never the runner's environment) |
| `.git(*args, cwd)`, `.git_ai(*args, cwd=None)` | wrappers around `.run`; `git_ai` runs the binary found on `.env["PATH"]` (the override when `E2E_CLIENT_GITAI_BIN` is set) |
| `.clone(remote: Remote, name=None) -> Path` | `git clone <remote.github_url> <home>/src/<name>`; origin stays the GitHub URL |
| `.commit(repo, message, files: Optional[dict[str, str]] = None) -> str` | writes files, `git add -A`, `git commit -m`, returns the new SHA |
| `.push(repo, ref="main")` | `git push origin <ref>` |
| `.wait_note_local(repo, sha, timeout=30) -> str` | for the `git_notes` backend: polls `git notes --ref=ai show <sha>` |
| `.wait_note_server(sha, timeout=30)` | for the `http` backend: polls `pg_query("SELECT content FROM notes WHERE commit_sha=%s", sha)` |
| `.whoami() -> str` | `git-ai whoami` stdout |

`FakeAgent` (`tests/e2e/lib/agent.py`):
| Member | Behaviour |
|---|---|
| `.session_id` (UUID string), `.session_key` (`"s_" + sha256("claude:"+session_id)[:14]`), `.transcript_path` | |
| `.edit(rel_path, new_content)` | PreToolUse checkpoint → write file → append transcript lines → PostToolUse checkpoint (tool `Edit`; `Write` if the file is new) |
| `.write(rel_path, content)` | same with tool `Write` |

Pytest markers (registered in `pytest.ini`): `slow` (long-running) and `contract` (wire-compatibility tests that must pass with any client build; T44 runs `-m contract` with `E2E_CLIENT_GITAI_BIN` set).

### Mock GitHub (`tests/mock-github/`; 09 §8.3)
- FastAPI app on port 8080. Loads every `routes/*.json` at startup (alphabetical). Route file schema: `{"method": "GET", "path": "/repos/{owner}/{repo}/pulls", "query": {"state": "all"}, "body_contains": "query RepoPRs", "status": 200, "headers": {"Link": "…"}, "body": <any JSON>}`; `query` and `body_contains` are optional filters. `{name}` segments match one path segment; their values replace `{name}` inside string values of `body` (recursive).
- Matching: runtime routes (most recent first), then file routes; first match wins; no match → `404 {"message": "Not Found (mock)"}`.
- Control endpoints: `GET /_mock/health` → `{"ok": true}`; `POST /_mock/routes` (route JSON) → 201; `DELETE /_mock/routes` (runtime routes only); `GET /_mock/requests` → list of `{method, path, query, body, headers}` (headers: only `authorization`, `accept`, `x-github-api-version`); `DELETE /_mock/requests`.
- Initial route file `routes/app_installation_token.json`: `POST /app/installations/{installation_id}/access_tokens` → 201 `{"token": "ghs_mock_{installation_id}", "expires_at": "2099-01-01T00:00:00Z"}`.

## Interfaces you consume
- T02's compose services and env; T08's `/healthz`, `/readyz`, `POST`/`GET /v1/test/clock`; later T10's dev login and T11's install nonce (fixtures skip clearly when they're still stubs).

## Steps
1. **`tests/e2e/Dockerfile`** (build context repo root):
   ```dockerfile
   # syntax=docker/dockerfile:1.7
   FROM rust:1.90-bookworm AS gitai-bin
   RUN apt-get update && apt-get install -y --no-install-recommends pkg-config libssl-dev && rm -rf /var/lib/apt/lists/*
   ARG GITAI_REV=cb36be43183841dfb378921eeb167469732667ce
   RUN --mount=type=cache,target=/usr/local/cargo/registry \
       OSS_BUILD=1 cargo install --locked --git https://github.com/git-ai-project/git-ai --rev ${GITAI_REV} --root /opt/git-ai git-ai

   FROM python:3.12-slim-bookworm
   RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates curl procps && rm -rf /var/lib/apt/lists/*
   COPY --from=ghcr.io/astral-sh/uv:0.13.5 /uv /uvx /usr/local/bin/
   COPY --from=gitai-bin /opt/git-ai/bin/git-ai /usr/local/bin/git-ai
   ENV UV_PROJECT_ENVIRONMENT=/opt/venv UV_PYTHON=3.12 UV_FROZEN=1 UV_LINK_MODE=copy
   COPY pyproject.toml uv.lock /opt/proj/
   RUN cd /opt/proj && uv sync --group e2e --no-install-project
   COPY tests/e2e/entrypoint.sh /usr/local/bin/entrypoint.sh
   ENTRYPOINT ["/usr/local/bin/entrypoint.sh"]
   WORKDIR /work
   ```
   Keep `GITAI_REV` identical to T02's `server/Dockerfile` (the Rust stage there builds the same binary for the Node image); the worker and the tests must run byte-identical CLI builds. This Rust stage only builds the pinned upstream `git-ai` binary; the runner itself is Python.
2. **`entrypoint.sh`**: install `/certs/rootCA.pem` into the system trust store (`update-ca-certificates`), export `SSL_CERT_FILE=/etc/ssl/certs/ca-certificates.crt`, then `exec "$@"` (CMP-006).
3. **`pytest.ini`** in `tests/e2e/`: `timeout = 300`, `addopts = -ra --strict-markers`, `markers =` with `slow: long-running` and `contract: wire-compatibility tests run against any client build (T44)`, `testpaths = .`.
4. **Compose env entry**: check that T02's `e2e-runner` service passes `E2E_CLIENT_GITAI_BIN` through (09 §10 G21). Don't edit `compose.yaml`; if the line is missing, report it to T02.
5. **Write `test_T09_harness.py` first** (table in "Tests to write"), then build `lib/` and `conftest.py` until it passes.
6. **`lib/stack.py`**: `Stack`, `WebSession` (cookie jar per session; `person_id` lazily from `GET /v1/session`). `Stack.session` posts the dev-login body above, omitting fields that are `None`.
7. **`lib/dev.py`** — `make_dev_user(stack, tmp_path, email, role, teams, login, notes_backend)`:
   1. `home = tmp_path / slug(email)`; create it.
   2. `env = {"HOME": home, "PATH": os.environ["PATH"], "SSL_CERT_FILE": "/etc/ssl/certs/ca-certificates.crt", "LANG": "C.UTF-8", "GIT_TERMINAL_PROMPT": "0"}`.
   3. If `os.environ.get("E2E_CLIENT_GITAI_BIN")` is non-empty: check the file exists and is executable (else fail the test with a clear message); create `home/bin/git-ai` as a symlink to it; prepend `home/bin` to `env["PATH"]`.
   4. `git config --global user.name "<local part>"`, `user.email <email>`, `init.defaultBranch main`, `url.file:///remotes/.insteadOf https://github.com/`.
   5. Write `~/.git-ai/config.json`: `{"api_base_url": stack.base_url, "notes_backend": {"kind": notes_backend}, "disable_version_checks": true, "disable_auto_updates": true}`.
   6. `git-ai install-hooks` (check exit 0; output is informational). Then make sure the daemon is running: check with the status subcommand of `git-ai bg` (see `src/commands/git_ai_handlers.rs:103` and the bg handler for the exact subcommand names) and start it if not. Record the daemon PID(s) for teardown.
   7. If `login`: `session = stack.session(email, role, teams)`; `nonce = session.post("/v1/install-nonce").json()["nonce"]`; run `git-ai exchange-nonce` with `INSTALL_NONCE=nonce`, `API_BASE=stack.base_url` (exit 0 required); `whoami` must contain the email.
   8. Teardown: stop the daemon (`git-ai bg` stop subcommand), then `pkill -f` anything still running with this `HOME` in its environment (use `/proc/<pid>/environ`), then delete `home`. On test failure first copy `home/.git-ai/` logs to `tests/e2e/artifacts/<test-name>/<slug>/`.
   9. `.commit()` runs `git-ai await` after `git commit` if that subcommand exists at the pinned commit (check `git_ai_handlers.rs:198`) to let the daemon finish; the `wait_note_*` helpers still poll.
8. **`lib/agent.py`** — `FakeAgent(dev, repo_dir, session_id, model)`:
   - Transcript: `<home>/.claude/projects/<repo path with "/" → "-">/<session_id>.jsonl`. Seed it from `tests/e2e/data/claude_transcript_template.jsonl` (copy of upstream `tests/fixtures/example-claude-code.jsonl` at the pinned commit, Apache-2.0; note the origin in `tests/e2e/data/README.md`), rewriting on each line `sessionId` → `session_id`, `cwd` → repo path, every `uuid`/`parentUuid` → fresh UUIDs (keeping the parent chain), assistant `message.model` → `model`, `timestamp` → now.
   - `edit(rel_path, content)`: `tool_use_id = "toolu_" + 24 random hex`; payload `{"session_id": sid, "transcript_path": path, "cwd": repo, "hook_event_name": "PreToolUse", "tool_name": "Edit", "tool_input": {"file_path": <absolute file path>}, "tool_use_id": tool_use_id}` → `dev.git_ai("checkpoint", "claude", "--hook-input", json.dumps(payload), cwd=repo)`; write the file; append two transcript lines (assistant `tool_use` for the file, user `tool_result`), each with a new `uuid` chained by `parentUuid`; repeat the checkpoint with `"hook_event_name": "PostToolUse"`.
9. **`lib/github.py`**: `sign(body: bytes, secret) -> "sha256=" + hmac_sha256_hex`; `deep_merge(a, b)`; `post_webhook(stack, event, payload, delivery_id)` with headers `X-GitHub-Event`, `X-GitHub-Delivery` (uuid4 if not given), `X-Hub-Signature-256`, `Content-Type: application/json`, `User-Agent: GitHub-Hookshot/mock`. Secret from env `GITHUB_WEBHOOK_SECRET`.
10. **`lib/db.py`**: `ch_query` (httpx to `CLICKHOUSE_URL`, basic auth from `CLICKHOUSE_USER`/`CLICKHOUSE_PASSWORD`, database `CLICKHOUSE_DB`) and `pg_query` (`psycopg.connect(MIGRATE_DATABASE_URL, autocommit=True)`, `dict_row`: the table owner, so row-level security doesn't hide rows and the `org` fixture can insert; 09 §10 G39 item 6).
11. **`conftest.py`**: the fixtures in the table, built from `lib/`. `stack` calls `wait_ready()` once per session. `mock_github` and `clock` reset after each test.
12. **Mock GitHub**: `tests/mock-github/app.py`, `requirements.txt` (`fastapi==0.115.*`, `uvicorn==0.30.*`), `Dockerfile` (`python:3.12-slim-bookworm`, `pip install -r requirements.txt`, `COPY app.py routes/ …`, `CMD ["uvicorn","app:app","--host","0.0.0.0","--port","8080"]`), `routes/app_installation_token.json`, `README.md` (route file format).
13. **`README.md`** in `tests/e2e/`: how to run (`task certs`, `task test:e2e`, `task test:e2e -- -k T14`, `task test:e2e -- -m contract`), the fixture reference, `E2E_CLIENT_GITAI_BIN`, how to add a test (file `test_<TASKID>_<what>.py`, functions `test_<TASKID>_<what>`, mark wire-compatibility tests `@pytest.mark.contract`), where artifacts go.

## Rules and edge cases
- A test must never depend on another test's state. Use unique emails (`f"dev-{uuid4().hex[:8]}@acme.test"`) and unique remote names per test unless the test owns a fixed fixture repo name (`acme/alpha`, `acme/beta`, `acme/gamma` from 09 §8.4; remove and recreate them per test).
- Never use the host's git config or HOME: every subprocess gets `DevUser.env`.
- Daemons left running break later tests; teardown must kill them even when the test fails.
- Don't hard-code timing sleeps; use `wait_for`.
- The fake agent must use only public CLI surfaces (`git-ai checkpoint …`), like upstream's own fuzzer does.
- Test file and function names use the upper-case task id: `test_T14_upload.py::test_T14_upload_counts`; integration checkpoints use `test_I1_…`.

## Tests to write
All in `tests/e2e/test_T09_harness.py`; run with `task test:e2e -- -k T09`.

| Test | Steps | Expected | Covers |
|---|---|---|---|
| `test_T09_stack_healthz` | `stack.get("/healthz")` | 200 `{"status":"ok"}` over HTTPS with the mkcert CA | CMP-006 |
| `test_T09_mock_github_routes` | `mock_github.add_route("GET", "/repos/{owner}/{repo}", {"full_name": "{owner}/{repo}"})`; GET `http://mock-github:8080/repos/acme/alpha` | 200 `{"full_name":"acme/alpha"}`; `requests()` has one entry | — |
| `test_T09_mock_github_file_route` | POST `/app/installations/42/access_tokens` | 201, token `ghs_mock_42` | — |
| `test_T09_webhook_signature` | `sign(b"{}", "s")` | equals `sha256=` + HMAC-SHA256 hex computed independently; `lib.github.post_webhook(stack, "ping", {"zen": "test"})` (inline payload; `tests/fixtures/github/` belongs to T22) returns 202 or 501 (stub), never 401 | — |
| `test_T09_clock` | `clock.set(2026-01-01T00:00Z)`; `clock.now()`; `pg_query("select value from deployment_settings where key='test.clock_now'")` | `now()` equals the set time; the row holds `"2026-01-01T00:00:00Z"`; after `reset()`, `now()` is within 5 s of real now | PLT-010 |
| `test_T09_remote_looks_like_github` (`contract`) | `bare_remote("acme/alpha")`; dev (login=False, notes_backend=`git_notes`) clones and pushes a commit | `git config remote.origin.url` = `https://github.com/acme/alpha.git`; `remote.log()` contains the SHA | CMP-001 |
| `test_T09_human_commit_gets_note` (`contract`) | dev (login=False, `git_notes`) commits a file without any agent | `wait_note_local` returns a note with no attestation lines, `"schema_version":"authorship/3.0.0"` and `"prompts":{}` (D38) | CMP-013 |
| `test_T09_fake_agent_ai_note` (`contract`) | same setup; `agent.write("src/a.py", 5 lines)`; human appends 2 lines to another file; commit | note contains a line starting with `agent.session_key + "::t_"` under `src/a.py` covering lines 1-5; metadata `sessions[agent.session_key].agent_id.tool == "claude"` and `.id == agent.session_id` | CMP-013 |
| `test_T09_client_bin_override` | set `E2E_CLIENT_GITAI_BIN` (via `monkeypatch.setenv`) to a wrapper script that prints `override` for `--version` and otherwise execs `/usr/local/bin/git-ai`; create a dev user (login=False) | `dev.git_ai("--version").stdout` contains `override`; unset → contains `1.7.7` | CMP-011 |
| `test_T09_dev_user_login` (`contract`) | `dev_user(email)` (login=True) | `whoami()` contains the email (skips with a clear reason until T10/T11 exist) | CMP-001 |
| `test_T09_ch_pg_helpers` | `pg_query("select 1 as x")`, `ch_query("select 1 as x")` | `[{"x":1}]` each | — |
| `test_T09_org_fixture` | `org("globex")`; read it with `pg_query`; end the test | the org exists during the test and is gone after teardown (09 §10 G39 item 8) | ORG-001 |
| `test_T09_mock_entra_login` | `oidc_login("alice@acme.test")` against `mock-entra`'s `entra-default` flow | a session for alice; `GET /v1/session` returns her | OPS-020 |
| `test_T09_mailbox` | send a test message to Mailpit's SMTP; `mailbox.latest("x@acme.test")` | returns it | — |
| `test_T09_otlp_replay` | `tools/otlp-replay/replay.py --token <shared JWT>` against the stack | exit 0; rows in `gitai.otel_metrics_sum` | OPS-020 |
| `test_T09_no_real_egress` | 09 §10 G38 item 4 | every real host refused and logged | OPS-020 |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass: `task test:e2e -- -k T09` exits 0 on a clean machine after `task certs` (only `test_T09_dev_user_login` may be skipped, until T10/T11 merge).
- [ ] `task test:e2e -- -m contract -k T09` selects exactly the four tests marked `contract` above.
- [ ] `docker compose -f deploy/compose/compose.yaml --env-file deploy/compose/.env.test --profile test run --rm e2e-runner git-ai --version` prints a version starting `1.7.7`, built from the same `GITAI_REV` with `OSS_BUILD=1` in release mode as the `git-ai` binary in the server image (`GITAI_BIN`, 09 §1).
- [ ] Teardown leaves no `git-ai` processes: `docker compose -f deploy/compose/compose.yaml --env-file deploy/compose/.env.test --profile test run --rm e2e-runner sh -c 'uv run --group e2e pytest tests/e2e -k T09; pgrep -x git-ai'` prints no PIDs after the pytest summary.
- [ ] `tests/e2e/README.md` documents every fixture, both markers and `E2E_CLIENT_GITAI_BIN`.
- [ ] `task fmt` and `task lint` exit 0 (`ruff check tests` clean, 09 §9).
- [ ] Hand-off notes filled in; PR description lists the Implements IDs, and its Evidence block holds the real, unedited output of the commands above, run on a committed tree (never retyped).

## Out of scope
- Tests of other tasks' features. GitHub webhook fixtures beyond the inline `ping` (T22 owns `tests/fixtures/github/`).
- The drift workflow (T44) and building the HEAD client binary.

## Hand-off notes
- The dev-login body follows 09 §10 B3 and T10 (`name`, not `display_name`; optional `parent_teams` map). If T10 changes it, update `lib/stack.py` in the integration step.
- T33: inside the worker's sandbox, set the same `url.file:///remotes/.insteadOf https://github.com/` in the sandbox HOME when `GITHUB_GIT_URL_TEMPLATE` starts with `file://`, so git-ai's own fetches hit the test remotes.
- Every task: name test files and functions `test_<TASKID>_<what>` with the upper-case id (for example `test_T14_upload_counts`) so `-k T14` selects them; mark wire-compatibility tests `@pytest.mark.contract`; add mock routes as files under `tests/mock-github/routes/<taskid>_*.json`.
- T44: `E2E_CLIENT_GITAI_BIN` must be a path inside the `e2e-runner` container (the repo is mounted at `/work`, so put the HEAD binary under the repo checkout, for example `/work/.drift/git-ai`).

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- Edition change: this task is language-neutral (Python harness, FastAPI mocks, compose). Only the amendment line, the evidence wording and the server-image wording changed. The e2e Dockerfile keeps its Rust stage because it builds the pinned upstream `git-ai` binary, not our server.
- Resolved (09 §1, G45: pin 0.13.5, applied above). Was an open question: the Dockerfile above copies `uv:0.8.0`, but 09 §1 and §10 G45 pin uv to exactly 0.13.5 for CI and the agent image. Suggested default: use `ghcr.io/astral-sh/uv:0.13.5` and keep it in step with the `setup-uv` input.
- The `test_T09_org_fixture`, `oidc_login` and `/auth/dev-login` calls depend on T10 and T08 as TypeScript routes (`server/packages/api/src/routes/auth_oidc.ts` and friends per 09 §4.2); the harness only speaks HTTP, so nothing else changes.

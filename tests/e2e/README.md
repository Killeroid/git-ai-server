# E2E harness (T09)

pytest tests that drive the **stock, unmodified git-ai CLI** (pinned rev `cb36be43183841dfb378921eeb167469732667ce`,
release build, `OSS_BUILD=1`) against the compose test stack, the way a developer laptop does. They run inside the
`e2e-runner` container (`tests/e2e/Dockerfile`: Python 3.12, uv 0.13.5, the CLI at `/usr/local/bin/git-ai`, the mkcert root
CA installed by `entrypoint.sh`).

## Running

```sh
task certs                       # once: mkcert certificates (deploy/compose/certs/)
task test:e2e                    # whole suite: starts the test stack, runs pytest in e2e-runner
task test:e2e -- -k T14          # one task's tests (names carry the upper-case task id; -k is case-insensitive)
task test:e2e -- -m contract     # wire-compatibility tests only (T44 runs these with E2E_CLIENT_GITAI_BIN set)
task test:e2e:waf                # upload and OTLP tests through the WAF (E2E_BASE_URL=https://waf:8443)
```

Inside the runner: repo at `/work`, `/remotes` shared with the worker, `/certs/rootCA.pem`, `/fixtures` (= `tests/fixtures`),
env from `deploy/compose/.env.test`. Public URL `https://gitai.localtest.me`; mocks at `http://mock-github:8080` and
`http://mock-entra:8080`; Mailpit `http://mailpit:8025` (SMTP `mailpit:1025`).

## Fixtures (`conftest.py`; names fixed by 09 section 8.2)

| Fixture | Returns |
|---|---|
| `stack` (session) | `Stack`: `.base_url` (`E2E_BASE_URL`, default `https://gitai.localtest.me`), `.client`, `.get/.post`, `.wait_ready(timeout=180)`, `.session(email, role="member", teams=(), name=None, parent_teams=None, orgs=None, home=None, platform_role=None, pending_org=None)` (dev login, needs T10; skips while it is a stub), `.admin` (session of `admin@acme.test`), `.oidc_login(email, provider)` |
| `dev_user` | `dev_user(email, role="member", teams=(), login=True, notes_backend="http", **dev_login_options) -> DevUser`: isolated `HOME`, git config, `~/.git-ai/config.json`, hooks, daemon, optional login (install nonce, needs T10 and T11). `DevUser`: `.email .home .env .session`, `.run`, `.git`, `.git_ai`, `.clone`, `.commit`, `.push`, `.wait_note_local`, `.wait_note_server`, `.whoami`. Daemons are stopped at teardown, also after a failure; CLI logs of a failed test are kept in `tests/e2e/artifacts/<test>/<user>/` |
| `bare_remote` | `bare_remote("acme/alpha") -> Remote` (`.path`, `.github_url`, `.log(ref="main")`): a bare repo under `/remotes`, removed at teardown. Clones use `https://github.com/<name>.git`, which `url.file:///remotes/.insteadOf` redirects |
| `fake_agent` | `fake_agent(dev, repo_dir, session_id=None, model="claude-sonnet-4-5") -> FakeAgent` (`.session_id .session_key .transcript_path`, `.edit(path, content)`, `.write(path, content)`): runs `git-ai checkpoint claude` as Claude Code's hooks do |
| `github_webhook` | `github_webhook(event, payload_file, patch=None, delivery_id=None)`: signs `/fixtures/github/<event>/<file>` (deep-merged with `patch`) with `GITHUB_WEBHOOK_SECRET` and posts it to `/hooks/github` |
| `mock_github` | `MockGithub`: `.add_route(method, path, body, status=200, headers=None, query=None, body_contains=None, times=None)`, `.requests()`, `.clear()`; reset after each test |
| `clock` | `Clock`: `.set(datetime)`, `.advance(timedelta)`, `.now()`, `.reset()` on `/v1/test/clock`; reset after each test. While the clock is held, worker retries and schedules do not become due: advance it |
| `wait_for` | `wait_for(predicate, timeout=30, interval=0.5, message="")`: first truthy value, else the test fails. Never `sleep` |
| `ch_query`, `pg_query` | `ch_query(sql, params=None)` (ClickHouse HTTP, `{name:Type}` parameters, count with `FINAL`) and `pg_query(sql, params=None)` (psycopg `%s`, as the table owner so row-level security hides nothing) return `list[dict]` |
| `org` | `org(slug, entra_groups=(), directory_source="entra", settings={}) -> {"id", "slug"}`: inserts an extra org with SQL (also its `org_entra_groups`, `settings` and a copy of the default org's per-org `job_schedules`); deleted with all its rows at teardown |
| `mock_entra` | Additive (not in 09 section 8.2): `set_graph(users, groups, page_size=None)`, `fail(status, retry_after=None)`, `heal()`, `requests()` on mock-entra's Graph; reset before and after each test |
| `mailbox` | Mailpit: `.latest(address)` (the full newest message) and `.code_for(address)` (six-digit code) |
| `oidc_login` | `oidc_login(email, provider="entra-default") -> WebSession` through `mock-entra` (needs T10) |

`WebSession`: `.email`, `.person_id`, `.get/.post/.put/.delete` with the session cookie and `X-Requested-With: gitai-web` on
mutating requests.

## Markers

- `slow`: long-running tests.
- `contract`: wire-compatibility tests that must pass with any client build. `task test:e2e -- -m contract`.

## E2E_CLIENT_GITAI_BIN

Set it to the path of a `git-ai` binary **inside the runner** (the repo is at `/work`, so for example `/work/.drift/git-ai`) and
every `DevUser` runs that binary instead of `/usr/local/bin/git-ai`. The server side keeps the pinned build. T44's drift job
uses it to run `-m contract` against upstream HEAD.

## Adding a test

Create `tests/e2e/test_<TASKID>_<what>.py` with functions `test_<TASKID>_<what>` (upper-case id, so `-k T14` selects them;
integration checkpoints use `test_I1_...`). Use only these fixtures, give every test its own emails
(`f"dev-{uuid4().hex[:8]}@acme.test"`) and remote names, never depend on another test, and mark wire-compatibility tests
`@pytest.mark.contract`. Add mock GitHub routes as files under `tests/mock-github/routes/<taskid>_*.json`. Skip a test for another
task's missing behaviour only with `@pytest.mark.skip(reason="needs T24: ...")`.

## Artifacts

`tests/e2e/artifacts/<test>/<user>/` holds a failed test's `*.log` files from `~/.git-ai/` (nothing else: credentials and databases are never copied). The directory ignores itself (`.gitignore` with `*`).

## Notes on the harness

- **Teardown check.** To prove no CLI process is left, use `pgrep -x git-ai` (exact process name). `pgrep -f git-ai` matches the wrapper `sh -c` that carries the text `git-ai` and always prints `1`.
- **`org` fixture.** Its teardown (`lib/orgs.py` `delete_org`) needs a superuser login: it sets `session_replication_role = replica` to skip foreign-key checks, and deletes only from base tables that have an `org_id` column (then the `orgs` row). Tables without that column are not touched.
- **`FakeAgent` transcript folder.** `<home>/.claude/projects/<repo path>/<session>.jsonl`, where the repo path has only `/` replaced by `-` (other characters stay as they are).
- **`mock_entra` fixture** (additive, not in 09 section 8.2): `set_graph(users, groups, page_size=None)`, `fail(status, retry_after=None)`, `heal()`, `requests()`; Graph state, failure injection and the request log are reset before and after each test. Graph groups list direct `members` (user or group ids) so nested groups work; see `tests/mock-entra/README.md`.
- **Egress log.** `/egress-log/access.log` is Squid's log (compose volume `egress-log`, read-only in the runner); the guard test asserts `TCP_DENIED/403 ... CONNECT <host>:443` for the four real hosts.
- **Replay clock.** `tools/otlp-replay/replay.py` stamps events with the wall clock, not the `clock` fixture.

## Human lines in a mixed commit

The pinned client (1.7.7) attributes every dirty line to the AI session once an AI checkpoint exists in the repo, unless the human edit was reported with `git-ai checkpoint known_human --editor <name> -- <file>`. `DevUser.human_edit(repo, path, content)` does that and works for a file the agent did **not** write (the note has `h_<hash>` lines and a `humans` map). Lines added to a file the agent wrote stay attributed to the AI session, with `checkpoint human` or `known_human`, relative or absolute path (`test_T09_fake_agent_same_file_human_lines_limit` pins this). A commit with no AI checkpoint at all gets `h_` lines for every file. Details and probe results: `docs/questions/T09-q3.md`, `docs/questions/T09-q1.md`.

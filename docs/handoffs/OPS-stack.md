# OPS-stack hand-off

## Built
Optional stack identity `STACK_ID` so every agent runs its own compose project, with no Docker lock.

- `deploy/compose/scripts/stack.sh` (new): the single source of project name and host ports. Subcommands `compose` (the COMPOSE prefix), `exports` (shell snippet for LOCAL_ENV), `id`, `guard` (port collision error, warning above 3 other stacks), `ls`, `down-guard`.
- `deploy/compose/scripts/check-stack-isolation.sh` (new): the repeatable proof (two ids, no shared project, network, volume or host port, optional concurrent integration runs, removes only its own ids).
- `Taskfile.yml`: `COMPOSE` is now `sh: stack.sh compose` (unset id gives exactly the old string `docker compose -f deploy/compose/compose.yaml`); `LOCAL_ENV` also rewrites the localhost ports of `DATABASE_URL`, `MIGRATE_DATABASE_URL`, `CLICKHOUSE_URL` and `BLOB_CONNECTION_STRING` to the shifted ones; guards and `stack:id` in `stack:up`, `stack:test`, `stack:stores` (and so `test:integration`, `db:types`); `stack:down` calls `down-guard`; new `stack:id` and `stack:ls`; `test:integration` forwards `{{.CLI_ARGS}}` to vitest (`task test:integration -- server/packages/core`).
- `deploy/compose/compose.yaml`: host ports are `${GITAI_PORT_PG:-5432}` and so on for Postgres, ClickHouse, Azurite, Caddy, WAF, and the two `host-ports` ports (Mailpit, Cube SQL). Container-side ports and `name: gitai` are unchanged. Nothing else hard-codes `gitai_`, `container_name:` or `COMPOSE_PROJECT_NAME` (grep checked; `.env.test` and `.env.example` need no change because the ports are process env, not file env).
- Docs: `deploy/compose/README.md`, `docs/agent-starter.md` (Docker rule and starter-prompt block), `docs/dev-environment.md` (per-stack state in the ledger, removal). `tests/e2e/README.md` mentions neither ports nor the lock: unchanged.
- One fix outside the tooling files: `server/packages/core/src/migrate.ts` (see Deviations).

## Design
- Offset: `1000 + (cksum(STACK_ID) mod 800) * 10` (POSIX `cksum`, deterministic on macOS and Linux), range 1000 to 8990, or `STACK_PORT_OFFSET=<n>`. Examples: `opsa` 2040 (Postgres 7472), `opsb` 1270 (6702), `t23` 1600 (7032). All shifted ports stay above 1024 and below 65535 (largest base 15432 + 8990).
- Collisions: the 7 base ports end in distinct digits except 443, 8123 and 8443, so a collision between two stacks or with the defaults needs an offset difference of exactly 320, 7680 or 8000, or an identical offset (1 in 800): about 0.5 percent per pair of ids. `guard` checks every needed host port before `up` and fails with `host port <p> (<NAME>) is already in use and not by project gitai-<id> (STACK_ID=<id>)`; a re-run of `up` on your own ports passes.
- `stack:down` refuses in a linked worktree (git dir differs from common dir) when `STACK_ID` is empty, unless `STACK_DOWN_DEFAULT=1`; in the main checkout without an id it prints a loud warning. No `down:all`.
- Images: compose names built images per project (`gitai-opsa-api`), so two worktrees with different source never share a tag. Layers come from the shared BuildKit cache, so builds are fast and layers are stored once; two stacks building at the same time do not conflict (observed: `gitai-api` and `gitai-opsa-api` have different image IDs, since the source differs). Making the tags shared (`image: gitai-api`) was rejected: it would let one worktree's `up` run another worktree's code.
- Certificates: `deploy/compose/certs/` is bind-mounted `:ro` into every stack; it is git-ignored, so each worktree needs `task certs` (idempotent) once, plus `cp deploy/compose/.env.example deploy/compose/.env`.
- Memory (observed, `docker stats`, Docker has 7.8 GB): a full default stack of 13 containers idles at about 0.9 GB (ClickHouse 0.5 GB); budget 1.5 GB while tests run; a stores-only stack about 0.3 GB. Recommended hard limit: 3 concurrent stacks; the guard warns when 3 or more others run (does not block).

## Tested how
Raw output is in the final message of the run that produced this file. Summary:
- `STACK_ID=opsa` and `STACK_ID=opsb` each ran `task stack:stores` at the same time, then `task test:integration` of `server/packages/core` (opsa) and `server/packages/worker` (opsb) at the same time: core 103 passed, worker 145 passed. Then `STACK_ID=opsa task test:e2e -- -k T09` (27 passed, 2 skipped as before: T11 nonce, T18/T19 fixtures) while `STACK_ID=opsb task test:integration -- server/packages/api` ran (190 passed).
- `STACK_ID=opsa task stack:down` removed only opsa (containers, volumes, networks); opsb and the default stack kept running (`task stack:ls`). `task stack:down` without an id in the worktree was refused. A port collision (`STACK_ID=opsc STACK_PORT_OFFSET=1270`) failed with the message above.
- Default stack (STACK_ID unset): see the final message (it was in use by another agent; the proof is recorded there, or listed as not done).
- `task fmt`, `task lint`, `task test:unit`, `task docs:lint`, gitleaks, `docs/agent-gates.sh`: final message.

## Deviations
- Edited `server/packages/core/src/migrate.ts` (T03/T04 file) and added a unit test in `migrate.test.ts`. Reason: with a shifted Postgres port the ClickHouse dictionary was created with `postgres:<shifted port>` and `dictionary_loads (FCT-011)` failed; the dictionary is read by ClickHouse inside the compose network where Postgres listens on 5432. A `localhost` or `127.0.0.1` URL now means port 5432 for the dictionary (as the host name already means `postgres`). Behaviour with `STACK_ID` unset is identical.
- Images are per-project, not shared tags (rationale above).
- `test:integration` forwards `CLI_ARGS` (needed for the subset proof; empty is the old behaviour).

## Contract gaps and questions
`docs/questions/OPS-q1.md`: proposed wording for 09 TS21 item 4, `docs/build-status.md` line 11 and AGENTS.md section 3, which still describe the shared lock. Not edited.

## Follow-ups
- Orchestrator: update dispatch prompts to the new `DOCKER` block in `docs/agent-starter.md`; every new worktree needs `task certs` and the `.env` copy once.
- Orchestrator: adopt OPS-q1 items 1 to 3; tell the T04 and T03 owners about item 4.
- Integrator: run `sh deploy/compose/scripts/check-stack-isolation.sh --tests` once on Linux CI hardware if the checkpoint wants it.
- Not done: no `down:all` (by request); the e2e `test:e2e:waf` target was not run (only its guard and `COMPOSE` prefix were exercised); the `web`, `otel` and `cube` profiles follow the same port variables but `web` has no host port.

## Notes for the integrator
- The `host-ports` container publishes Mailpit and Cube SQL on `127.0.0.1` only; the shifted ports follow the same rule.
- A stack left behind by a crashed agent: `task stack:ls`, then `STACK_ID=<id> task stack:down` for that id only.

## Review notes
None addressed to this work.

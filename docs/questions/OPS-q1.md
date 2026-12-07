# OPS-q1: wording that still mentions the shared Docker lock

Raised by OPS-stack-isolation. Nothing here was changed: contracts and planning documents are not edited by this tooling change.

## 1. 09 section 10.8 TS21 item (4), "Test lock"
Current: "agents run Docker work through a shared lock directory (`<git common dir>/docker.lock`); the lock path must be absolute."

Proposed: "agents run Docker work in their own compose project: `export STACK_ID=<task id>` (project `gitai-<id>`, shifted host ports, `deploy/compose/scripts/stack.sh`); no lock. The shared lock directory (`<git common dir>/docker.lock`, absolute path) applies only to the default stack (`STACK_ID` unset)."

## 2. docs/build-status.md line 11
Current: "Shared Docker rule: take `$(git rev-parse --git-common-dir)/docker.lock` (mkdir) before any compose or `task stack:*` work; never leave a lock-waiter running."

Proposed: "Docker rule: set `STACK_ID=<your task id>` for all Docker work (own project, own ports, no lock); never run `task stack:down` without it; at most 3 stacks at once."

## 3. AGENTS.md section 3 (commands)
Proposed addition after the `task stack:down` line: `export STACK_ID=t23   # optional: your own isolated compose project and host ports (task stack:id, task stack:ls)`. Also: `task test:integration -- <vitest file filter>` now passes the arguments to vitest, and "task test (takes no arguments)" is unchanged.

## 4. Defect found while proving isolation (fixed, needs the owner of T03/T04 to know)
`server/packages/core/src/migrate.ts` `chVarsFromConfig` took the ClickHouse dictionary's Postgres port from `DATABASE_URL`. From the host that URL is `localhost:<published port>`; ClickHouse reaches Postgres inside the compose network on 5432. With a shifted port (STACK_ID) `migrate` configured the dictionary with `postgres:7472` and `dictionary_loads (FCT-011)` failed. It only worked before because the published and the container port were both 5432. Fix made (smallest possible): a `localhost`/`127.0.0.1` URL means port 5432 for the dictionary, as the host name already means `postgres`; one unit test added (`ch_vars_localhost_port_is_the_in_network_port`). This edits a file owned by T04/T03; it is outside this task's tooling files and is listed in the hand-off for the integrator.

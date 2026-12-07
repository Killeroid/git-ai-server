# CHU1 hand-off

## Built
Least-privilege ClickHouse users (OTL-010, T18-q4 proposed default, owner-approved 2026-12-03).
- `server/packages/core/src/migrate.ts`: `provisionClickhouseUsers(config, vars)`, called by `api migrate` after the ClickHouse migrations. Creates (and rotates the password of, as a sha256 hash) `gitai_collector`, `gitai_worker`, `gitai_api` for every user whose password is set, and grants: collector `INSERT` on `gitai_landing.*` and `otel_quarantine.*`; worker `SELECT, INSERT, ALTER DELETE, ALTER UPDATE, dictGet` on `gitai.*` plus role `gitai_quarantine_admin`; api the same on `gitai.*` only. Idempotent. Skipped when no password is set (Azure).
- `server/packages/core/src/config.ts`: optional secrets `CLICKHOUSE_COLLECTOR_PASSWORD`, `CLICKHOUSE_WORKER_PASSWORD`, `CLICKHOUSE_API_PASSWORD` (unit test in `config.test.ts`).
- Migrations `0403_quarantine_role_otel_delete.sql` (role gets `ALTER DELETE` on `gitai.otel_*` and `ALTER UPDATE` on quarantine) and `1810_mv_definers.sql` (all 14 materialized views `DEFINER = CURRENT_USER SQL SECURITY DEFINER`).
- Compose: api, worker and the collector override `CLICKHOUSE_USER` and `CLICKHOUSE_PASSWORD`; `.env.example` and `.env.test` carry the three fake passwords; README lists them.
- Helm, Bicep: fifth CHI user `gitai_collector` (INSERT only), secret `clickhouse-collector-password` (kvNames, SecretProviderClass, ABAC condition), collector env uses it; worker grant gains `ALTER UPDATE`. Tests updated in `deploy/helm/tests/test_chart.py` and `deploy/infra/tests/test_bicep_parity.py`.
- `core/test/ch_users.int.test.ts`: logs in as each user and proves the grants.

## Tested how
- Real ClickHouse 25.8 (STACK_ID=chu1). Findings: a view without a definer runs as the inserter (collector failed with missing SELECT on the landing table), so 1810 is needed; lightweight `DELETE FROM` also needs `ALTER UPDATE(_row_exists)`.
- Integration `ch_users.int.test.ts`: 6 passed (collector inserts into landing and quarantine, the scrub views fill `gitai.otel_logs` through the definer, cannot SELECT quarantine, cannot INSERT or ALTER or DROP elsewhere; worker reads and deletes quarantine and `gitai.otel_*`, cannot DROP, TRUNCATE or CREATE; api cannot touch quarantine; every view has a definer; idempotent and password rotation).
- Core unit tests: 100 passed. Helm and infra pytest: 54 passed; `helm lint` ok; `helm template | kubeconform`: 74 valid, 0 invalid, 4 skipped (no schema).
- Whole e2e `STACK_ID=chu1 task test:e2e`: 138 passed, 3 skipped (T48 x2, otel-helper binary). ClickHouse `system.query_log` shows the stack ran as `gitai_api`, `gitai_worker` and `gitai_collector`. Final gate output: see the final message of the run.

## Review fixes
Prod guard in `loadConfig` (all three passwords or none; not the login name or `gitai`; unit test `clickhouse_user_passwords_prod_guard`). Provisioning errors are masked (passwords and hashes) and cut to one line. Integration test: rotation restored in `finally`, user and role grants revoked in `afterAll`, denials for collector on landing and api on landing. Deployment-order note in `deploy/helm/README.md`.

## Deviations
- Migration numbers: the definer file is `1810`, not `04xx`, because the runner applies files in version order and the views exist only after `1804` (and after OTEL1's 1806-1808) (CHU1-q1 item 5).
- `ALTER UPDATE` added beside `ALTER DELETE` (CHU1-q1 item 3).
- Edited T04's `migrate.test.ts` assumption that every `04xx` file is large (one line); T42's chart and Bicep tests for the new user.

## Contract gaps and questions
- docs/questions/CHU1-q1.md: 09 amendment (G50 item 2 and G51 user list, section 7 env vars, view definer rule, numbering).
- docs/questions/CHU1-q2.md: Cube still uses the admin user in compose; shared env file exposes sibling passwords locally; integration suites still run as admin.

## Follow-ups
- Orchestrator: write the 09 amendment from CHU1-q1. Every new ClickHouse view must carry a definer.
- T42/T46/T49: add `clickhouse-collector-password` to Key Vault, the Terraform mirror and `kind:up`'s `gitai-clickhouse-users` Secret.

## Notes for the integrator
`api migrate` needs access management for the migrate user; in compose `gitai` has it. Existing stacks pick the users up on the next migrate.

## Review notes
None.

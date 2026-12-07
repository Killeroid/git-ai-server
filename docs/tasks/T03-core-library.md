# T03 — `core` package: config, errors, stores, clock, raw archive, settings, audit

> Incorporates 09 §10 amendments: A1, A3, A5, A7, E2, F2, G2, G7, G10, G23, G24, G27, G28, G31, G32, G33, G34, G35, G36, G39, G53, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M0 |
| Wave | 1 |
| Size | M |
| Depends on | T01 |
| Blocks | T04 |
| Implements | ORG-025 (partly: startup check), ORG-007 (partly: the transaction helpers), ORG-011 (partly: the resolver), PLT-009 (partly: the `Clock` interface, `SystemClock`, `TestClock`; queue `now` arguments are T05), NFR-025 (partly: the prod check on the dictionary login), NFR-026 (partly: the prod check on the runtime login), PLT-013 (partly: parsing and validation; exiting non-zero is T08/T05 `main`), IDN-012 (partly: `loadConfig` rejects `DEV_AUTH=1` with `APP_ENV=prod`; the process exit is T08), PLT-018 (partly: the async-insert helper), PLT-019, PLT-020 (partly: the audit function; the audit-log route is T40), PLT-021 (partly: container access and the `raw` key format), PLT-022, NFR-009 (partly: `RawArchive.put` completes before the caller acks; callers are T14 and T16), ING-012 (partly: the archive mechanics), NFR-020 (partly: JSON logging setup), PRV-001 (partly: the `per_person_views=false` default), TRN-007 (partly: the `retention_days.transcripts=null` default; enforcement is T41), IDN-035 (partly: the `AppError` codes; the mapping is T08) |
| Branch | `task/T03-core-library` |

**Goal:** Build the shared library `@gitai/core` that the api and worker both use (config, errors, store connections, clock, durable raw archive, settings, audit, ClickHouse helper, logging) plus placeholder modules other tasks replace.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/core test` passes with `task stack:stores` running, and `pnpm exec eslint server/packages/core --max-warnings 0` and `pnpm --filter @gitai/core exec tsc -b` are clean.

## Goal
Build the shared library `@gitai/core` (directory `server/packages/core`) that the api and worker both use: configuration from environment variables, the shared error type, connections to Postgres, ClickHouse and Blob storage, an injectable clock, the durable raw-upload archive (D52), typed settings with defaults, the audit log writer, a ClickHouse insert helper, AES-256-GCM secret sealing and logging setup. It also creates **placeholder modules** with the exact public types other tasks own (`auth` for T12, `notes` for T14, `jobs` for T05, `migrate` for T04, `email` and `pending` for T48), so those tasks can be built in parallel against real types (09 §10 A5), and it owns the generated database row types (`task db:types`, 09 §10 TS3).

## Read first
- `SPECS.md` §24 (PLT-009, PLT-013, PLT-018 to PLT-022 and the tables in 24.3), §4 (IDN-012), §6 (ING-012), §22 (NFR-009, NFR-020).
- `docs/09-build-contracts.md` §1 (npm packages), §2 (layout, file-name rule), §3.2 (`raw_batches`), §3.5 (the org), §3.6 (blob containers and keys), §5.0 (Rust-to-TypeScript mapping), §5.1 (`@gitai/core` interface: implement exactly), §5.2 (auth types), §5.3 (notes types), §7 (environment variables), §8, §9, §10 A3, A5, E2, F2, G53, §10.8 TS1 to TS9.
- `docs/02-decisions.md` D63 (multiple orgs; replaces D15), D42 (retention settings), D52 (durable ingest).
- `docs/handoffs/T03.md` if present (the Rust-era build recorded the language-neutral gaps that are folded into this file).

## Context
- Package `@gitai/core` in `server/packages/core` (09 §2, §10.8 TS2). 09 calls it "core". ESM only; imports between files use the `.js` suffix (NodeNext).
- Layout: the package is created by T01's workspace scaffold (a `package.json`, `tsconfig.json` and vitest config may already exist; adopt and extend them). You own everything under `server/packages/core/` except the files listed under "You own" as placeholders.
- OTLP ingest (09 §10 G33): `Config` has `otel_authenticator: "proxy" | "oidc" | "shared"` (`proxy` default; parsed from `OTEL_AUTHENTICATOR`, any other value is a startup error), `otel_proxy_token: Secret<string> | null` (`OTEL_PROXY_TOKEN`, at least 32 bytes, required only when the authenticator is `proxy` and `APP_ENV=prod`, 09 §10 G36 item 15) and `otel_collector_url` (`OTEL_COLLECTOR_URL`, default `http://otel-collector:4318`).
- Multiple orgs per deployment (D63, 09 §10 G34): `ORG_ID` seeds the default org; rows carry the org of the request or job (see "Multiple orgs" below).
- **Durable ingest (D52):** every upload batch from the CLI (metrics, notes, logs) is gzip-compressed and written to Blob **before** the api replies 2xx, so ClickHouse can be rebuilt by replaying `raw/`. If the Blob write fails, the api must answer 5xx so the client retries (the CLI retries every error; 05 §3.5, §5.1). Metrics batches are archived after prompt exclusion (09 §10 C1); that ordering is the caller's job (T16), `RawArchive` stores whatever bytes it is given.
- Blob containers (09 §3.6, §10 E2): `raw` (key `raw/{org_id}/{kind}/{yyyy}/{mm}/{dd}/{batch_id}.json.gz`, 09 §10 G36 item 10), `cas` (T21), `backups` (T43), `cache` (T36, PR-attribution cache; env var `BLOB_CONTAINER_CACHE`, default `cache`, 09 §10 G7) and `downloads` (T19; `BLOB_CONTAINER_DOWNLOADS`, 09 §10 G27). In dev and test Blob is Azurite, reached through `BLOB_CONNECTION_STRING`. In production it's Azure Blob with workload identity, reached through `BLOB_ACCOUNT_URL`.
- Test clock: when `APP_ENV=test`, the clock is settable through `POST /v1/test/clock` (route by T08). Every place that needs "now" must use `stores.clock.now()`, never `new Date()` or `Date.now()` without an argument, so tests can move time (for example the 24 h untracked grace period).
- Settings live in the Postgres `settings` table (T04 creates it) as `jsonb`; missing keys fall back to defaults defined here.
- Environment variables that are read by other processes, not by the api or worker, are **not** fields of `Config`: `CLICKHOUSE_TCP_ENDPOINT` (OTel collector, T18), `NEXT_PUBLIC_DEV_AUTH` (web build, T13), `CUBEJS_*` (Cube, T35). `TEST_CLOCK_ENABLED` is implied by `APP_ENV=test` (09 §7) and also not a field.
- Dependencies (09 §1 and §10.8 TS7 only): add to `server/packages/core/package.json` `kysely`, `pg`, `zod`, `@clickhouse/client`, `@azure/storage-blob`, `@azure/identity`, `pino`, `uuid`; dev: `kysely-codegen`, `@types/pg`, `@types/node`. Versions are those pinned in `pnpm-lock.yaml` by T01; if T01 did not pin one, use the major version named in 09 §1 and record the resolved version in the hand-off. Nothing else.
- Property names are spelled exactly as in the contract (`org_id`, `database_url`, `blob_key`); there is no case conversion (09 §5.0, TS5). Functions are camelCase.
- **Wire and data hygiene from the Rust build (language-neutral gaps, fold in):**
  - An environment variable set to the empty string counts as unset.
  - After a transaction that ran `set_config('app.org_id', …, true)`, Postgres leaves the setting as an empty string (not unset) on that pooled connection, so the policy text `current_setting('app.org_id', true)::uuid` fails with `invalid input syntax for type uuid: ""`. The policy is `NULLIF(current_setting('app.org_id', true), '')::uuid` (09 §10 G53); your test-schema policies use it, and both helpers always set both settings.
  - `settings.KNOWN_KEYS` has 20 entries (the 18 in 09 §5.1's first list plus `cost_allocation_days` and `unlanded_settle_days` from 09 §10 G40). `test.clock_now` is **not** a known key: it lives in `deployment_settings` (09 §10 G36 item 4), and T05 copies it into `stores.test_clock`; `settings.get` never reads it.
  - `audit_log.at` is the Postgres transaction time (the 09 signature has no clock), so tests that move the test clock must not assert on it.

**Multiple orgs (09 §10 G34, D63).** `Config` has `platform_data_access: "full" | "none"` (`full` default) and the three platform group ids (`entra_platform_superuser_group_id`, `entra_platform_operator_group_id`, `entra_platform_analyst_group_id`, all `string | null`); the org id is `default_org_id` (still from `ORG_ID`). Add `db.withOrg` and `db.withPlatform` (09 §10 G34 item 11, G53): open a transaction, run `select set_config('app.org_id', $1, true)` and `select set_config('app.org_scope', '', true)` (or, for `withPlatform`, `app.org_id` = the nil uuid and `app.org_scope` = `'all'`), run the callback, commit when it resolves, roll back when it throws. Every `Stores` helper that touches an org table takes a `Tx` or an `org: Uuid` and uses these. `settings.get(tx, org, key)` implements the layering in item 9 (org row unless locked, then `deployment_settings`, then built-in default) and returns `{ value, source, locked }`; list settings merge `add`/`remove`. `RawArchive.put` writes `raw/{org_id}/{kind}/…`. Logs carry the request's or job's `org_id`. Tests: `with_org_hides_other_orgs` (two orgs, RLS on), `settings_layering_order`, `settings_locked_ignores_org_value`, `list_setting_merge`.

**Onboarding without directory sync (09 §10 G35, D64).** `Config` gains `smtp_url: Secret<string> | null`, `email_from: string | null`, `secrets_encryption_key: Secret<Buffer>` (required, 32 bytes, base64 in `SECRETS_ENCRYPTION_KEY`), `secrets_encryption_key_previous: Secret<Buffer> | null` (`SECRETS_ENCRYPTION_KEY_PREVIOUS`, rotation only; `crypto.open` falls back to it, 09 §10 G36), `platform_superuser_emails: string[]` (lowercased); every `ENTRA_*` field becomes optional. Prod startup fails unless `PLATFORM_SUPERUSER_EMAILS` or `ENTRA_PLATFORM_SUPERUSER_GROUP_ID` is set (ORG-025). Add placeholder modules `email` (`send(to, subject, body): Promise<void>`, resolves and logs without the body) and `pending` (`hold(…)` throws `AppError.coded(403, "pending_approval", …)`), replaced by T48 (09 §10 A5 pattern). Add `crypto.seal` and `crypto.open` (AES-256-GCM via `node:crypto`, random 12-byte nonce prefixed, 16-byte tag appended) for `oidc_providers.client_secret_enc`. Settings defaults: `pending_upload_hold_days` 7, `pending_upload_quota_mb` 500, `join_request_retry_days` 30.

**Consistency resolutions (09 §10 G36).** Signatures (items 6, 10, 14): `settings.get(tx, org, key): Promise<Resolved>` with `Resolved = { value, source, locked }` and `settings.value(tx, org, key, schema)` (the typed read most callers use; the zod schema replaces Rust's `DeserializeOwned`); `audit.record(tx, org: Uuid | null, actor, action, target, details)` (null org = platform action); `RawArchive.put(tx, org, kind, principal_id, body)` with key `raw/{org_id}/{kind}/{yyyy}/{mm}/{dd}/{batch_id}.json.gz`; `RawKind` = `"metrics" | "notes" | "logs" | "otlp_metrics" | "otlp_logs" | "otlp_traces" | "cas" | "bundle"`; the `pending` placeholder has the final signature `hold(tx, person, org, kind, bytes, content_type, content_encoding)`. `OTEL_PROXY_TOKEN` is required only when `OTEL_AUTHENTICATOR=proxy` and `OTEL_SHARED_TOKEN` only when it is `shared` (item 15). The test clock is read from `deployment_settings` key `test.clock_now` (item 4). The steps below use these signatures; if any older wording remains, these win.

## You own
- `server/packages/core/**` except these files, which you create as placeholders and their owners then replace:
  - `src/auth/index.ts` (and the `src/auth/` directory) → T12
  - `src/notes.ts` → T14
  - `src/jobs.ts` → T05
  - `src/migrate.ts` → T04
  - `src/email.ts` → T48 (09 §10 G35 item 10)
  - `src/pending.ts` → T48 (09 §10 G35 item 8, G36 item 10)
  - `test/migrate.int.test.ts` → T04; `test/jobs.int.test.ts` and `src/jobs/payloads.ts` → T05 (they create these; you don't, 09 §10 G39)
  - `src/directory/` is not created by you; T10 owns it and adds its export line to `src/index.ts` under the registration-line exception (09 §10 A4, A6).
- `server/packages/core/src/db/schema.generated.ts` (generated, committed; 09 §10 TS3). Every later task whose migration changes the schema regenerates it in its own PR.
- `server/packages/core/scripts/db-types.ts` (the script behind `task db:types`).
- The `db:types` target in `Taskfile.yml` if T01 did not already define it (a Taskfile target is a registration line, 09 §10 A4).

## Interfaces you provide
Implement exactly these public items (from 09 §5.1 and §10 A3). Module layout (file-name rule in 09 §2):

```
src/index.ts          the package entry: export * from the modules below (this is the one place `export *` is allowed); namespaces are
                      `export * as settings from "./settings.js"` and likewise audit, ch, db, crypto, policy (from ./auth/index.js), notes, jobs, migrate, email, pending
src/config.ts         Config, loadConfig, ConfigError, Secret
src/error.ts          AppError
src/stores.ts         Stores, connectStores, blobContainer logic
src/blob.ts           BlobStore interface and the Azure implementation
src/clock.ts          Clock, SystemClock, TestClock
src/ids.ts            Uuid, newId, toSafeInt
src/raw.ts            RawArchive, RawKind, createRawArchive
src/settings.ts, src/audit.ts, src/ch.ts, src/crypto.ts
src/telemetry.ts      createLogger, getLogger (pino bootstrap)
src/json.ts           JsonValue
src/db/index.ts       Db, Tx, withOrg, withPlatform; src/db/schema.generated.ts
src/auth/index.ts, src/notes.ts, src/jobs.ts, src/migrate.ts, src/email.ts, src/pending.ts   placeholders
```

1. `config.ts` — one field per variable in 09 §7 and §10 F2 that the api or worker reads, parsed once with zod. Property names are the snake_case spelling below; `T | null` replaces Rust's `Option<T>`.
   ```ts
   export type AppEnv = "dev" | "test" | "prod";
   export interface Config {
     app_env: AppEnv;                         // APP_ENV (required)
     public_base_url: string;                 // required, must start with https://
     default_org_id: Uuid;                    // ORG_ID, required; seeds the default org only (09 §10 G34)
     org_name: string;                        // ORG_NAME, required; the default org's name
     log_level: string;                       // default "info"
     database_url: Secret<string>;            // required; runtime login, data only (09 §10 G24)
     migrate_database_url: Secret<string> | null;   // MIGRATE_DATABASE_URL; schema owner; only `api migrate` needs it (T04 errors if absent there)
     clickhouse_url: string; clickhouse_user: string; clickhouse_password: Secret<string>;
     clickhouse_db: string;                   // default "gitai"
     clickhouse_pg_host: string | null;       // CLICKHOUSE_PG_HOST: Postgres host as ClickHouse sees it (T04 dictionaries)
     clickhouse_pg_user: string; clickhouse_pg_password: Secret<string>;   // required: read-only login for ClickHouse dictionaries (09 §10 G23)
     blob_account_url: string | null; blob_connection_string: Secret<string> | null;   // exactly one required
     blob_container_raw: string; blob_container_cas: string; blob_container_backups: string; blob_container_cache: string; blob_container_downloads: string;   // defaults raw/cas/backups/cache/downloads (09 §10 G7, G27)
     entra_tenant_id: string | null; entra_client_id: string | null; entra_client_secret: Secret<string> | null;
     entra_admin_group_id: string | null; entra_manager_group_id: string | null;
     entra_team_group_prefix: string | null; entra_claude_licence_group_id: string | null;
     entra_authority_url: string | null;      // ENTRA_AUTHORITY_URL; null = https://login.microsoftonline.com/{tenant}/v2.0
     graph_api_url: string;                   // GRAPH_API_URL, default https://graph.microsoft.com/v1.0
     entra_platform_superuser_group_id: string | null; entra_platform_operator_group_id: string | null; entra_platform_analyst_group_id: string | null;
     platform_data_access: "full" | "none"; platform_superuser_emails: string[];
     secrets_encryption_key: Secret<Buffer>; secrets_encryption_key_previous: Secret<Buffer> | null;
     smtp_url: Secret<string> | null; email_from: string | null;
     dev_auth: boolean;                       // DEV_AUTH is "1" or "true"
     oauth_token_signing_secret: Secret<string> | null;   // OAUTH_TOKEN_SIGNING_SECRET (HS256 key for CLI access tokens, 09 §10 B1); at least 32 bytes when set
     github_app_id: number | null; github_app_private_key_path: string | null;
     github_webhook_secret: Secret<string> | null;
     github_api_url: string;                  // default https://api.github.com
     github_graphql_url: string;              // default https://api.github.com/graphql
     github_git_url_template: string;         // default https://x-access-token:{token}@github.com/{full_name}.git
     github_oauth_client_id: string | null; github_oauth_client_secret: Secret<string> | null;
     github_oauth_base_url: string;           // GITHUB_OAUTH_BASE_URL, default https://github.com
     github_saml_token: Secret<string> | null; github_org_login: string | null; github_enterprise_slug: string | null;
     cube_url: string | null; cube_api_secret: Secret<string> | null;
     otel_authenticator: "proxy" | "oidc" | "shared"; otel_proxy_token: Secret<string> | null; otel_collector_url: string;
     otel_shared_token: Secret<string> | null; otel_jwt_private_key_path: string | null;
     otel_token_ttl_seconds: number;          // default 3600
     mirror_root: string;                     // default /var/lib/gitai/mirrors
     gitai_bin: string;                       // default /usr/local/bin/git-ai
     gitai_service_api_key: Secret<string> | null; gitai_pinned_version: string | null;
     worker_concurrency: number;              // default 4
   }
   export function loadConfig(env?: Record<string, string | undefined>): Config;   // default env = process.env; used by tests with a map
   export function testClockEnabled(config: Config): boolean;                       // app_env === "test"
   export class ConfigError extends Error { missing: string[]; invalid: { name: string; reason: string }[] }
   export class Secret<T> { constructor(value: T); reveal(): T; toJSON(): "***"; toString(): "***"; [Symbol.for("nodejs.util.inspect.custom")](): "***" }
   ```
   Credential-bearing URLs (`database_url`, `migrate_database_url`, `blob_connection_string`, `smtp_url`) are `Secret<string>` so that a logged or inspected `Config` shows `***` for them (this is how the "password part is hidden" rule of the Rust build is met; open question 3 below). Callers use `.reveal()`.

   Validation:
   - Required variables (09 §10 G32 item 8): in `dev` and `test`, every field above whose type has no `| null` and has no default. In `prod`, additionally every `| null` field except `migrate_database_url`, `clickhouse_pg_host`, `entra_authority_url`, `github_enterprise_slug`, the Blob pair (exactly one of the two), and these groups (09 §10 G35, G36 items 1 and 15): the Entra fields (`ENTRA_TENANT_ID`, `ENTRA_CLIENT_ID`, `ENTRA_CLIENT_SECRET`: all or none; the Entra group ids and `GRAPH_API_URL` are optional), SMTP (`SMTP_URL`, `EMAIL_FROM`: both or neither), the platform bootstrap (at least one of `PLATFORM_SUPERUSER_EMAILS` and `ENTRA_PLATFORM_SUPERUSER_GROUP_ID`), `OTEL_PROXY_TOKEN` (required only when `OTEL_AUTHENTICATOR=proxy`) and `OTEL_SHARED_TOKEN` (required only when it is `shared`). A partly-set group becomes an invalid entry `{ name: "<first name>", reason: "set all or none" }` (checked only in `prod`); neither bootstrap variable becomes a missing entry naming both. `loadConfig` collects every missing name, in 09 §7 order, and throws `ConfigError` whose `missing` lists them and whose message is `missing A, B, C` (the binaries print it and exit non-zero, PLT-013). Check for missing variables before the invalid checks: when anything is missing, `invalid` is empty; otherwise `invalid` lists every invalid variable and the message is `invalid NAME: reason; …`.
   - `APP_ENV=prod` with `DEV_AUTH=1` → invalid `{ name: "DEV_AUTH", reason: "must not be enabled in prod" }` (IDN-012).
   - `PUBLIC_BASE_URL` must start with `https://` (the CLI panics on non-HTTPS OAuth) → else invalid `PUBLIC_BASE_URL`.
   - Neither or both Blob variables set → invalid `{ name: "BLOB_*", … }`.
   - `OAUTH_TOKEN_SIGNING_SECRET` set and shorter than 32 bytes → invalid `{ name: "OAUTH_TOKEN_SIGNING_SECRET", reason: "must be at least 32 bytes" }`.
   - A numeric variable that doesn't parse as an integer, a `SECRETS_ENCRYPTION_KEY` that is not base64 of exactly 32 bytes, or an unknown `OTEL_AUTHENTICATOR` or `PLATFORM_DATA_ACCESS` value → invalid with that name.
   - `APP_ENV=prod` and `CLICKHOUSE_PG_USER` equal to the user in `DATABASE_URL` → invalid `{ name: "CLICKHOUSE_PG_USER", reason: "must be a separate read-only login" }` (09 §10 G23, NFR-025).
   - `MIGRATE_DATABASE_URL` set and its user equal to the user in `DATABASE_URL` or to `CLICKHOUSE_PG_USER` → invalid `{ name: "MIGRATE_DATABASE_URL", reason: "must be a separate schema-owner login" }`, in every environment (09 §10 G24).
2. `error.ts` — `AppError` exactly as 09 §5.1, plus:
   - `code` and `status` are set by the factories: `unauthenticated` 401, `forbidden` 403, `per_person_disabled` 403, `not_found` 404, `invalid_request` 400, `conflict` 409, `not_implemented` 501, `internal` 500; `coded(status, code, message)` carries its own status and code (09 §10 G39 item 3: the §4.1 codes added in G34 to G37, `org_forbidden`, `no_org`, `pending_approval`, `setting_locked`, `otel_proxy_required`, `code_invalid`, `email_not_configured`, `shared_token_single_org`).
   - `publicMessage()`: `internal` returns `"internal error"` (never leak details; the cause stays on `error.cause` for the log); others return their message.
   - `static from(e: unknown): AppError` (the TypeScript form of the three Rust `From` impls): returns `e` unchanged if it is an `AppError`; Kysely's `NoResultError` becomes `notFound("row")`; an Azure `RestError` with `statusCode === 404` becomes `notFound("blob")`; anything else becomes `internal(e)`.
3. `stores.ts` (09 §5.1 plus §10 A3):
   - `connectStores(config)` builds a Kysely `Db` over a `pg` `Pool` (`max: 20`, `connectionTimeoutMillis: 5000`; the pool is also exposed as `stores.pool`), a ClickHouse client (`createClient({ url, username, password, database })`), the five Blob containers up front (so a bad Blob configuration fails at startup; it does not create containers, T02's `blob-init` does), the clock (`TestClock` when `APP_ENV=test`, else `SystemClock`; `test_clock` is the same object), `RawArchive` over the `raw` container, and a pino logger from `createLogger("<service>", config.log_level)`.
   - `stores.blobContainer(name)` returns the pre-built `BlobStore` for `raw`, `cas`, `backups`, `cache`, `downloads` and throws `AppError.internal` (message names the container) for any other name (09 §10 G7, A3). `stores.blob` is the `cas` container. `stores.close()` ends the pool and closes the ClickHouse client.
   - With `APP_ENV=prod`, after connecting run `SELECT rolsuper, rolcreaterole, rolcreatedb FROM pg_roles WHERE rolname = current_user`; if any is true, fail with an error naming the login and the attribute (09 §10 G24, NFR-026). The binaries print it and exit 1 (G10).
   - `blob.ts`: `BlobStore` per 09 §5.1 over `@azure/storage-blob`. From `BLOB_CONNECTION_STRING`: `BlobServiceClient.fromConnectionString(cs)` (Azurite connection strings carry `BlobEndpoint`; plain http is allowed). From `BLOB_ACCOUNT_URL`: `new BlobServiceClient(url, new DefaultAzureCredential())` from `@azure/identity` (picks up the workload-identity environment variables `AZURE_CLIENT_ID`, `AZURE_TENANT_ID`, `AZURE_FEDERATED_TOKEN_FILE`). `put` uploads with the given `content_type` and `content_encoding`; `get` throws `AppError.notFound("blob")` for a missing blob; `list(prefix)` pages through `listBlobsFlat({ prefix })`.
4. `clock.ts`: `interface Clock { now(): Date }`, `SystemClock`, and `TestClock` with `now()`, `set(at: Date | null)` and `get(): Date | null` (null = follow the system clock). `get` exists so T08's `GET /v1/test/clock` (09 §10 F1) can report the fixed value. `clock.ts` is the only file that may call `new Date()` or `Date.now()` with no argument.
5. `ids.ts`: `type Uuid = string`; `newId()` = `uuid` package `v7()`; `toSafeInt(s: string): number` (throws `AppError.internal` when the decimal string is not a safe integer, 09 §5.0).
6. `raw.ts`: `RawKind` and `RawArchive` exactly as 09 §5.1, plus `createRawArchive(store: BlobStore, clock: Clock): RawArchive` (tests use it with a failing store).
   `put`: `batch_id = newId()`; `now = clock.now()`; key `raw/{org_id}/{kind}/{yyyy}/{mm}/{dd}/{batch_id}.json.gz` (zero-padded UTC parts from `now`; 09 §10 G34 item 6, G36 item 10); gzip `body` with `node:zlib` (promisified `gzip`, default level, so the event loop is not blocked); `store.put(key, bytes, { content_type: "application/json", content_encoding: "gzip" })`; then `INSERT INTO raw_batches (id, org_id, kind, blob_key, size_bytes, principal_id, received_at) VALUES (...)` through `tx` with `size_bytes` = uncompressed length and `received_at = now`. Return `batch_id`. Any failure → `AppError.internal`. `get(blob_key)` returns the decompressed bytes.
7. `settings.ts`:
   ```ts
   export type Source = "org" | "deployment" | "builtin";
   export interface Resolved { value: JsonValue; source: Source; locked: boolean }
   export function get(tx: Tx, org: Uuid, key: string): Promise<Resolved>;                  // 09 §10 G34 item 9, G36 item 14
   export function value<T>(tx: Tx, org: Uuid, key: string, schema: ZodType<T>): Promise<T>;
   export function set(tx: Tx, org: Uuid, key: string, value: JsonValue, actor: Uuid): Promise<void>;   // does not commit; the caller's withOrg does
   export function defaultFor(key: string): JsonValue | undefined;
   export const KNOWN_KEYS: readonly string[];
   ```
   Defaults (complete; from 09 §5.1 and SPECS 24.3): `per_person_views=false`, `min_team_size=5`, `production_environments=["production","prod"]`, `github_backfill_days=540`, `prompt_exclusion_patterns=[]`, `untracked_grace_hours=24`, `late_note_reconcile_days=30` (G28), `seat_costs=[]`, `low_coverage_threshold=0.8`, `retention_days.transcripts=null`, `retention_days.review_bodies=null`, `retention_days.raw_uploads=35`, `retention_days.quarantine=90`, `personal_key_days=90`, `leaver_processing_days=30` (G31), `pending_upload_hold_days=7`, `pending_upload_quota_mb=500`, `join_request_retry_days=30` (G35, G36 item 14), `cost_allocation_days=35`, `unlanded_settle_days=14` (G40).
   `get`: resolve in the G34 item 9 order (org row unless the key is locked in `deployment_settings`, then the deployment row, then `defaultFor(key)`); if none, throw `AppError.invalidRequest("unknown setting " + key)`. `value`: `schema.parse` of the resolved value; a failed parse → `AppError.internal` with the key name in the log (not in the message). `set`: reject keys not in `KNOWN_KEYS` with `invalidRequest`; run `INSERT ... ON CONFLICT (org_id, key) DO UPDATE SET value = EXCLUDED.value, updated_by = EXCLUDED.updated_by` and `audit.record(tx, org, actor, "settings.update", key, { value })` in the caller's transaction.
8. `audit.ts`: `record(tx: Tx, org: Uuid | null /* null = platform action, G36 item 6 */, actor: Uuid | null, action: string, target: string, details: JsonValue): Promise<void>` runs `INSERT INTO audit_log (id, org_id, actor_person_id, action, target, details, at) VALUES (newId(), $org, $actor, $action, $target, $details, now())`. `at` is Postgres `now()` (see Context). Because a `Db` and a `Tx` are interchangeable in Kysely, a caller that has no transaction may pass `stores.pg`; the declared parameter type is `Tx | Db`.
9. `ch.ts`: `insertRows(stores, table, rows)` inserts in chunks of 10 000 with `format: "JSONEachRow"` and `clickhouse_settings: { async_insert: 1, wait_for_async_insert: 1 }`; `exec(stores, sql, params?)` runs `client.command` (or `query` when it returns rows is not needed here). Errors → `AppError.from`. `Int64`/`UInt64` columns come back as strings (09 §5.0).
10. `crypto.ts`: `seal(config, plaintext)` returns `nonce(12) || ciphertext || tag(16)` using the current `secrets_encryption_key`; `open(config, sealed)` tries the current key then `secrets_encryption_key_previous`, and throws `AppError.internal` if neither opens it (09 §10 G35, G36 item 19). Also export the key-level `sealWith(key, plaintext)` and `openWith(key, sealed)` that these call.
11. `telemetry.ts` (09 §10.8 TS9): `createLogger(service: string, level: string): Logger` returns a pino logger: JSON output, `base: { service }`, ISO timestamps, and `redact` with censor `"***"` for the paths `authorization`, `cookie`, `["x-api-key"]`, `token`, `secret`, `password`, `raw_json`, `body` and the same names one level down (`*.authorization`, `*.cookie`, `*["x-api-key"]`, `*.token`, `*.secret`, `*.password`, `*.raw_json`, `*.body`). `getLogger()` returns the logger last created (or a default `info` logger). Callers create child loggers with `org_id` and `request_id` or `job_id` (09 §9 item 5). Never `console.*`.
12. `db/index.ts`: `type Db`, `type Tx` per 09 §5.1 (`Database` comes from `schema.generated.ts`), and `withOrg` and `withPlatform` as described under "Multiple orgs". `withOrg` runs `await sql\`select set_config('app.org_id', ${org}, true), set_config('app.org_scope', '', true)\`.execute(tx)` as the first statement of the transaction. Only these two helpers open org-scoped transactions (09 §10 TS3).
13. **Placeholders** (types exact; bodies are stubs the owner replaces; each file starts with `// Placeholder. Owned by Txx.`):
    - `auth/index.ts` (T12): the 09 §5.2 types: `Role`, `PlatformRole`, `Via`, `OrgCtx`, `PlatformGrant`, `Principal` (the four-variant union on `kind`), and `resolveCli(stores, headers)` and `resolveWeb(stores, cookies)` that throw `AppError.unauthenticated()`. Implement for real, because they are trivial: `isOrgAdmin(p)` (a `user` whose `org.via` is `{ kind: "membership", role: "admin" }`), `principalId(p)` (person id for `user` and `pending`, key id for `personal` and `service`; T12 may refine), and `requireScope(p, scope)` (`user` and `pending` hold the five CLI scopes `notes:read`, `notes:write`, `metrics:write`, `logs:write`, `cas:write` per 09 §10 G39 item 1; `personal` and `service` check their `scopes`; otherwise `AppError.forbidden`). The `policy` namespace with the 09 §5.2 signatures: `perPersonEnabled` resolves `false`; `canViewPerson` resolves `principalId` equals the subject for a person principal; `viewablePeople` resolves `{ kind: "only", person_ids: [self] }` (service: `[]`); `canReadTranscript(p, owner)` is `isOrgAdmin(p)` or a platform `superuser` grant or `owner === person id` (09 §10 G34 item 10).
    - `notes.ts` (T14): `NoteRange`, `NoteSessionRow { session_key: string; agent: string | null; model: string | null; external_session_id: string | null; human_author: string | null }`, and the four functions from 09 §5.3 (`currentNote`, `currentRanges`, `sessions`, `hasNote`) rejecting with `AppError.notImplemented()`.
    - `jobs.ts` (T05): the header comment and `export {};` and nothing else. (T05 adds the queue functions; per 09 §10 A2 they take an explicit `now: Date`.)
    - `migrate.ts` (T04): `export async function run(config: Config): Promise<void> { throw AppError.notImplemented(); }` with the message "migrations not implemented yet (T04)" in the comment.
    - `email.ts` (T48): `send(to: string, subject: string, body: string): Promise<void>` that resolves after logging (recipient and subject only, never the body).
    - `pending.ts` (T48): `hold(tx: Tx, person: Uuid, org: Uuid, kind: RawKind, bytes: Uint8Array, content_type: string, content_encoding: string | null): Promise<Uuid>` throwing `AppError.coded(403, "pending_approval", "awaiting approval")`.
14. `db/schema.generated.ts` and `task db:types` (09 §10 TS3): see "Database row types and ordering with T04" below.

## Interfaces you consume
- Postgres tables `raw_batches`, `settings`, `audit_log` are created by T04's migration (wave 2, after you; the seeded SQL is already in `server/migrations/postgres/0401_init.sql`). Your integration tests create them themselves with the DDL below, guarded by `CREATE TABLE IF NOT EXISTS`, in a throwaway schema (see Steps). T04's DDL is authoritative; if it differs, T04 wins.
  ```sql
  CREATE TABLE IF NOT EXISTS raw_batches (id uuid PRIMARY KEY, org_id uuid NOT NULL, kind text NOT NULL, blob_key text NOT NULL,
    size_bytes int NOT NULL, principal_id uuid NULL, received_at timestamptz NOT NULL, replayed_at timestamptz NULL,
    held_for_person_id uuid NULL, held_until timestamptz NULL,
    updated_at timestamptz NOT NULL DEFAULT now());
  CREATE TABLE IF NOT EXISTS settings (org_id uuid NOT NULL, key text NOT NULL, value jsonb NOT NULL, updated_by uuid NULL,
    created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, key));
  CREATE TABLE IF NOT EXISTS audit_log (id uuid PRIMARY KEY, org_id uuid NULL /* NULL = platform action, 09 §10 G36 item 6 */, actor_person_id uuid NULL, action text NOT NULL,
    target text NOT NULL, details jsonb NOT NULL DEFAULT '{}', at timestamptz NOT NULL, updated_at timestamptz NOT NULL DEFAULT now());
  ```
  For `with_org_hides_other_orgs` also create, in the test schema, `deployment_settings (key text PRIMARY KEY, value jsonb NOT NULL, locked bool NOT NULL DEFAULT false, updated_at timestamptz NOT NULL DEFAULT now())` (needed by `settings.get`), enable row-level security on `raw_batches`, `settings` and `audit_log`, and add the policy of 09 §10 G53: `USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all')` (for `audit_log` the plain form, as T04 does).
- The compose stores (T02) for integration tests: `task stack:stores`. Azurite already has the `raw`, `cas`, `backups`, `cache` and `downloads` containers (T02 `blob-init`).
- The seeded SQL `server/migrations/postgres/*.sql` (T04 seed), used only by `task db:types` (below).

## Database row types and ordering with T04
`kysely-codegen` generates `Database` from a **migrated** database, but the migration runner is T04's (wave 2, after you). To keep T03 buildable on its own, **default (recommended):** `scripts/db-types.ts` creates a scratch database `gitai_types_<8 hex>` through `MIGRATE_DATABASE_URL`, creates the table `public._migrations(version int, name text, checksum text, applied_at timestamptz)` (T04's runner creates the same table before applying anything, 09 §10 G24 row; the seeded SQL refers to it), applies the seeded `server/migrations/postgres/*.sql` files in order with plain `pg` queries (no tracking), runs `kysely-codegen --dialect postgres --url <scratch url> --out-file server/packages/core/src/db/schema.generated.ts --exclude-pattern "public._migrations"` (spawn with an argument array, never a shell string), and drops the scratch database. Commit the generated file. T04 then changes the apply step to call its own `migrate.runPostgres` and must regenerate with an empty diff. `Taskfile.yml` target: `db:types: pnpm --filter @gitai/core exec tsx scripts/db-types.ts` (needs `task stack:stores`). The Kysely type for `bigint` and `numeric` columns is `string` and for `timestamptz` it is `Date` (codegen defaults, 09 §5.0); do not override them.

## Steps
1. Add the dependencies above to `server/packages/core/package.json` and make sure the package has `test` (vitest, projects `unit` and `integration`), `typecheck` and `build` scripts (adopt T01's scaffold; do not add other tooling).
2. Write the unit tests in "Tests to write" for `config`, `error`, `clock`, `ids`, `settings.defaultFor`, `crypto`, `telemetry` and the placeholders first; run `pnpm --filter @gitai/core exec vitest run --project unit` and see them fail.
3. Write `config.ts` with `loadConfig` doing all parsing through zod. Parse booleans: only `"1"` and `"true"` are true. Treat an empty string as unset. Make `Secret` hide its value in `JSON.stringify`, `String()` and `util.inspect` (see "Rules").
4. Write `error.ts`, `clock.ts`, `ids.ts`, `json.ts`.
5. Write `blob.ts` and `stores.ts`.
6. Write `raw.ts`, `db/index.ts`, `settings.ts`, `audit.ts`, `ch.ts`, `crypto.ts`, `telemetry.ts`.
7. Write the placeholder modules and `index.ts`.
8. Run `task stack:stores`, then `task db:types`, and commit `schema.generated.ts`. Hand-write nothing in that file.
9. Write the integration tests in `server/packages/core/test/*.int.test.ts` (need `task stack:stores`). They read `DATABASE_URL`, `MIGRATE_DATABASE_URL`, `CLICKHOUSE_URL`, `CLICKHOUSE_USER`, `CLICKHOUSE_PASSWORD`, `BLOB_CONNECTION_STRING` from the environment (the `task test:integration` target sets them), defaulting to the `.env.test` values with host names replaced by `localhost` (`postgres://gitai:gitai@localhost:5432/gitai`, `http://localhost:8123`, Azurite at `http://localhost:10000/devstoreaccount1`).
9a. Database logins (09 §10 G39 item 6): DDL and test setup run through `MIGRATE_DATABASE_URL` (the schema owner, default `postgres://gitai:gitai@localhost:5432/gitai`); the row-level-security assertions in `with_org_hides_other_orgs` run through the runtime login `gitai_app` (`DATABASE_URL`, default `postgres://gitai_app:gitai_app@localhost:5432/gitai`), which owns no table and isn't a superuser, so the policies apply. Test setup creates that login if it is missing (idempotent, `CREATE ROLE ... LOGIN NOSUPERUSER NOCREATEROLE NOCREATEDB`, through the schema-owner login, because T04's `migrate` may not have run) and grants it the table privileges in the test schema exactly as T04's migration does.
10. Isolation in integration tests (09 §8.1): each test file creates a schema `t_<random>` and sets `search_path` on its pools (a `pg.Pool` with `options: "-c search_path=t_xxx"`, one pool per login), runs the DDL above, and drops the schema at the end (also on failure, in `afterAll`). Each file creates its own org ids; files may run in parallel.
11. Run every command in "Definition of done".

## Rules and edge cases
- Never call `new Date()` or `Date.now()` without an argument outside `clock.ts` (09 §9 item 3). The unit test `no_utc_now_outside_clock` reads every `.ts` file under `src/` that is not `clock.ts` or a `*.test.ts` and fails if it matches `new Date()` or `Date.now()`.
- Never log secrets: every secret field of `Config` is a `Secret` (see item 1), so `JSON.stringify(config)`, `util.inspect(config)` and a pino log of the config print `***` for it. The set is: `database_url`, `migrate_database_url`, `clickhouse_password`, `clickhouse_pg_password`, `blob_connection_string`, `entra_client_secret`, `secrets_encryption_key`, `secrets_encryption_key_previous`, `smtp_url`, `oauth_token_signing_secret`, `github_webhook_secret`, `github_oauth_client_secret`, `github_saml_token`, `cube_api_secret`, `otel_proxy_token`, `otel_shared_token`, `gitai_service_api_key`.
- `RawArchive.put` must not insert the `raw_batches` row if the Blob write failed, and must reject if the row insert fails (the blob is then an orphan; acceptable, retention deletes it).
- `settings.value` on a key whose stored JSON doesn't parse with the given schema → `AppError.internal`, with the key name in the log (not in the message).
- `settings.set` does not commit; the caller's `withOrg` does.
- No non-null assertions, `any`, `@ts-ignore` or unchecked `as` casts (09 §9 item 3); throw `AppError` or `ConfigError`, never `new Error` for an expected failure. No `console.*`.
- Every Promise is awaited or returned (`no-floating-promises`).

## Tests to write
Unit (`pnpm --filter @gitai/core exec vitest run --project unit`; files `src/*.test.ts`):

| Test | Input | Expected |
|---|---|---|
| `config_minimal_ok` | map with APP_ENV=test, PUBLIC_BASE_URL=https://x, ORG_ID=<uuid>, ORG_NAME=a, SECRETS_ENCRYPTION_KEY (32 bytes base64; required in every environment by 09 §10 G35), DATABASE_URL, CLICKHOUSE_URL/USER/PASSWORD, CLICKHOUSE_PG_USER/PASSWORD, BLOB_CONNECTION_STRING | returns a `Config`; defaults applied: `clickhouse_db=="gitai"`, `worker_concurrency==4`, `graph_api_url=="https://graph.microsoft.com/v1.0"`, `github_oauth_base_url=="https://github.com"`, `otel_token_ttl_seconds==3600` (PLT-013) |
| `config_missing_required_names_variable` | minimal map without DATABASE_URL | throws `ConfigError` with `missing` equal to `["DATABASE_URL"]` (PLT-013 AC1) |
| `config_lists_every_missing_variable` (PLT-013 AC3) | minimal map without DATABASE_URL and CLICKHOUSE_URL; then `prod_minimal` without GITHUB_APP_ID and without any ENTRA_* variable, GITHUB_ENTERPRISE_SLUG and MIGRATE_DATABASE_URL (Entra is optional, 09 §10 G35) | `missing` equals `["DATABASE_URL", "CLICKHOUSE_URL"]`, message `missing DATABASE_URL, CLICKHOUSE_URL`; then `missing` equals `["GITHUB_APP_ID"]`; then `prod_minimal` with only `ENTRA_TENANT_ID` set → `invalid` has `{ name: "ENTRA_TENANT_ID", reason: "set all or none" }`; then without both `PLATFORM_SUPERUSER_EMAILS` and `ENTRA_PLATFORM_SUPERUSER_GROUP_ID` → `missing` names both |
| `config_prod_minimal_ok` | `prod_minimal`: minimal + APP_ENV=prod + every variable G32 item 8 makes required in prod | returns a `Config` |
| `config_rejects_dev_auth_in_prod` | `prod_minimal` + DEV_AUTH=1 | `invalid` contains `DEV_AUTH` (IDN-012) |
| `config_rejects_http_base_url` | PUBLIC_BASE_URL=http://x | `invalid` contains `PUBLIC_BASE_URL` |
| `config_requires_exactly_one_blob_source` | both blob vars set; then neither | `invalid` contains `BLOB_*` both times |
| `config_reads_f2_variables` | minimal + OAUTH_TOKEN_SIGNING_SECRET (40 bytes), GRAPH_API_URL, ENTRA_AUTHORITY_URL, CLICKHOUSE_PG_HOST, GITHUB_OAUTH_BASE_URL | each field holds the given value (secrets via `.reveal()`) |
| `config_rejects_shared_dict_login_in_prod` (NFR-025) | `prod_minimal` with DATABASE_URL user `gitai`, CLICKHOUSE_PG_USER=`gitai`; then CLICKHOUSE_PG_USER=`gitai_dict`; then minimal without CLICKHOUSE_PG_PASSWORD | `invalid` contains `CLICKHOUSE_PG_USER`; then a `Config`; then `missing` equals `["CLICKHOUSE_PG_PASSWORD"]` |
| `config_rejects_shared_migrate_login` (NFR-026) | minimal + MIGRATE_DATABASE_URL with the same user as DATABASE_URL; then with user `gitai` while DATABASE_URL uses `gitai_app` | `invalid` contains `MIGRATE_DATABASE_URL`; then a `Config` |
| `config_rejects_short_signing_secret` | OAUTH_TOKEN_SIGNING_SECRET=`short` | `invalid` contains `OAUTH_TOKEN_SIGNING_SECRET` |
| `config_empty_string_is_unset` | minimal with GITHUB_APP_ID="" and CLICKHOUSE_DB="" | `github_app_id` is null and `clickhouse_db` is `"gitai"` |
| `config_debug_hides_secrets` | `util.inspect(cfg)` and `JSON.stringify(cfg)` with every secret set | output contains `***` and none of the secret values |
| `app_error_status_codes` | each factory | status and code per item 2 (`internal` `publicMessage()` is `"internal error"`) |
| `app_error_from` | an `AppError`, a Kysely `NoResultError`, an Azure `RestError` with status 404, a plain error | same instance; `not_found`; `not_found`; `internal` |
| `test_clock_set_and_reset` | `set(t)`, `now()`, `get()`, `set(null)` | returns `t`, `get()` equals `t`, then a time within 1 s of real now (PLT-009) |
| `new_id_is_v7_and_ordered` | two calls in sequence | both have version 7; second sorts after the first (PLT-022) |
| `to_safe_int` | `"42"`, `"9007199254740993"`, `"x"` | 42; throws; throws |
| `settings_defaults_complete` | every key in `KNOWN_KEYS` | `defaultFor(k)` is defined (`null` counts as defined); `per_person_views` false, `min_team_size` 5, `github_backfill_days` 540; 20 keys (PLT-019 AC1) |
| `crypto_seal_open_roundtrip_and_rotation` | seal with key A; open with a config whose current key is B and previous is A; then a config with neither | plaintext equal; then throws `AppError` (`internal`) |
| `log_redaction` (09 §10 TS9) | pino logger writing to a buffer; log objects with `authorization`, `cookie`, `x-api-key`, `token`, `secret`, `password`, `raw_json`, `body`, each top-level and one level nested | every value is `"***"`; `service` field present |
| `no_utc_now_outside_clock` | scan `src/` | no `new Date()` or `Date.now()` outside `clock.ts` and test files |
| `principal_helpers` | `{ kind: "personal", scopes: ["analyze:read"] }`; a `user` with org role admin; a `pending` | `requireScope(p, "analyze:read")` passes and `isOrgAdmin` is false; the user is `isOrgAdmin`; the pending person holds the five CLI scopes (09 §10 G39 item 1) and is not an admin |
| `public_surface` | import the package entry | exports every name in 09 §5.1 (`loadConfig`, `ConfigError`, `Secret`, `AppError`, `connectStores`, `SystemClock`, `TestClock`, `newId`, `toSafeInt`, `createRawArchive`, and the namespaces `db`, `settings`, `audit`, `ch`, `crypto`, `policy`, `notes`, `jobs`, `migrate`, `email`, `pending`) |

Integration (`pnpm --filter @gitai/core exec vitest run --project integration`; files `test/*.int.test.ts`: `audit`, `clickhouse_helpers`, `org_isolation`, `raw_archive`, `settings`, `stores`; stores running):

| Test | Steps | Expected |
|---|---|---|
| `raw_archive_roundtrip` | `put(tx, org, "metrics", null, bytes of {"v":1})`, then `get(blob_key)` from the `raw_batches` row | bytes equal; key matches `^raw/<org>/metrics/\d{4}/\d{2}/\d{2}/[0-9a-f-]{36}\.json\.gz$`; `size_bytes == 7` (ING-012, PLT-021) |
| `raw_archive_uses_test_clock` | TestClock set to `2026-01-02T03:04:05Z`, `put` | key starts with `raw/<org>/metrics/2026/01/02/`; `received_at` equals the set time |
| `raw_archive_blob_failure_writes_no_row` | `createRawArchive` with a `BlobStore` test double whose `put` always rejects; call `put` | rejects with an `AppError` of kind `internal`; `raw_batches` has 0 rows (NFR-009) |
| `settings_default_then_set` | `value("per_person_views", z.boolean())` → set `true` inside `withOrg` → `value` again | `false`, then `true`; one `audit_log` row with action `settings.update` and the actor (PLT-019 AC2) |
| `settings_set_is_idempotent` | `set("min_team_size", 7, a)` twice | one `settings` row with 7 (two audit rows, one per call) |
| `settings_rejects_unknown_key` | `set("nope", 1, actor)` | rejects with `AppError` kind `invalid_request` |
| `settings_layering_order` (ORG-011) | deployment row for `min_team_size`, then an org row | org value wins; delete the org row: deployment value (`source: "deployment"`); delete both: built-in default |
| `settings_locked_ignores_org_value` | deployment row `locked = true` plus an org row | deployment value, `locked: true` |
| `list_setting_merge` | a list setting with `add` and `remove` in the org row over a deployment list | the merged list (G34 item 9) |
| `with_org_hides_other_orgs` (ORG-007) | two orgs with rows in `settings` and `raw_batches`; as `gitai_app` inside `withOrg(A)`, then `withOrg(B)`, then `withPlatform`, then on the same pooled connection outside any helper | only A's rows, only B's rows, all rows; outside the helpers no rows and **no** `invalid input syntax for type uuid` error |
| `audit_record_in_transaction` | begin a transaction, `record(tx, …)`, roll back; then `record(stores.pg, …)` | 0 rows after the rollback; 1 row after the second call with the given actor, action, target and details (PLT-020) |
| `ch_insert_visible_immediately` | create a temp ClickHouse table, `insertRows` 3 rows, then `SELECT count()` straight away | 3 (PLT-018 AC2) |
| `stores_connect_dev` | `connectStores(config_from_test_env)` | resolves; `SELECT 1` works on pg and ch; `blob.list("")` doesn't error; `blobContainer(name)` works for `raw`, `cas`, `backups`, `downloads`, `cache` and throws for `nope`; `test_clock` is non-null and `=== clock` in `APP_ENV=test` and null otherwise |
| `stores_reject_privileged_runtime_login` (NFR-026) | `APP_ENV=prod` config whose DATABASE_URL is the compose superuser `gitai`; then the runtime login `gitai_app` | `connectStores` rejects with an error naming `gitai` and `rolsuper`; then resolves |

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `pnpm --filter @gitai/core test` exits 0 (unit and integration, with `task stack:stores` running).
- [ ] `pnpm exec eslint server/packages/core --max-warnings 0`, `pnpm exec prettier --check server/packages/core` and `pnpm --filter @gitai/core exec tsc -b` exit 0.
- [ ] The `public_surface` unit test passes: every public item in "Interfaces you provide" is exported with these exact names (declarations come from `tsc -b`).
- [ ] `grep -L '^// Placeholder. Owned by T' server/packages/core/src/auth/index.ts server/packages/core/src/notes.ts server/packages/core/src/jobs.ts server/packages/core/src/migrate.ts server/packages/core/src/email.ts server/packages/core/src/pending.ts` prints nothing.
- [ ] `grep -rnE 'new Date\(\)|Date\.now\(\)' server/packages/core/src --include='*.ts' | grep -v clock.ts | grep -v '\.test\.ts'` prints nothing.
- [ ] `task db:types` on a stack with the stores running leaves `git diff --exit-code server/packages/core/src/db/schema.generated.ts` clean.
- [ ] 09 §9 holds.
- [ ] Hand-off notes filled in; the PR's Evidence block is the real, unedited output of these commands, run on a committed tree (not retyped or summarised), and the PR description lists the Implements IDs.

## Out of scope
- HTTP mapping of `AppError` and the process exit on a bad config (T08 api `main`, T05 worker `main`), migrations (T04), job queue (T05), real auth (T12), real notes functions (T14), the directory client (T10).

## Hand-off notes
- `Stores` has `test_clock` (09 §10 A3), so T08 can set and read the clock without a cast. `blob` is the `cas` container; other containers via `blobContainer(name)` for `raw`, `cas`, `backups`, `cache`, `downloads`.
- `audit.record` takes no clock; `audit_log.at` is the Postgres transaction time. Tests that move the test clock must not assert on `audit_log.at`.
- Tell T12, T14, T05, T04, T48 which placeholder file they replace, and that they must keep the exported names and signatures unchanged.
- Tell T04 that `Config.clickhouse_pg_host` carries `CLICKHOUSE_PG_HOST` for the dictionary source host, that `task db:types` applies the seeded SQL until T04 swaps in its runner, and that the generated file must not change.
- Tell T05 that `stores.test_clock` is filled from `deployment_settings` key `test.clock_now` by the worker runtime in `APP_ENV=test` (09 §10 G36 item 4); `settings.get` does not read it.
- Tell T08 that `loadConfig` throws `ConfigError` (`missing` lists every missing variable, message `missing A, B`; otherwise `invalid` names the variables); `main` must print it and exit non-zero (PLT-013, IDN-012). `connectStores` rejects for a privileged prod login, and `main` exits 1 (G10). `TestClock.get` backs `GET /v1/test/clock`; `AppError.code`, `.status` and `.publicMessage()` give the HTTP mapping.
- Tell T47 that `crypto.open` handles the key rotation (`SECRETS_ENCRYPTION_KEY_PREVIOUS`); `api reencrypt-secrets` is T47's.
- Tell T50 and T40 that `cost_allocation_days` and `unlanded_settle_days` exist in `settings.KNOWN_KEYS` with the G40 defaults; validators are T40's.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
1. **`db:types` ordering (09 §10 TS3 vs T04 after T03).** What: the generated row types need a migrated database, but the runner is T04's. Suggested default (implemented above): T03's script applies the seeded SQL to a scratch database and runs `kysely-codegen`; T04 swaps in its runner and must produce an identical file. Alternative: hand-write a minimal `Database` for `raw_batches`, `settings`, `audit_log`, `deployment_settings` until T04 merges. Not done because it would need to be thrown away and drifts from the real DDL.
2. **`principalId` for key principals.** 09 §5.2 gives `principalId(p): Uuid` without saying what it is for `personal` and `service`. Placeholder default: the person id for `user` and `pending`, and `key_id` for `personal` and `service` (what `raw_batches.principal_id` stores). T12 decides and may change the body (not the signature).
3. **Credential URLs as `Secret<string>`.** The Rust `Config` printed the URL with the password masked. TypeScript has no per-field Debug, so `database_url`, `migrate_database_url`, `blob_connection_string` and `smtp_url` are `Secret<string>` (09 §5.1 says "secrets are `Secret<T>`"). Consumers call `.reveal()`. If 09 prefers plain strings with a masking inspect, say so before T04, T08 and T05 build on it.
4. **ClickHouse timestamps over JSONEachRow.** `DateTime64(3, 'UTC')` columns accept ISO-8601 strings only with `date_time_input_format = 'best_effort'`. Suggested default: `ch.insertRows` sets `date_time_input_format: 'best_effort'` in `clickhouse_settings` (09 §5.1 lists only the two async-insert settings). Writers (T16, T17, T24, T30, T34) may instead pass `"YYYY-MM-DD HH:MM:SS.fff"` strings.
5. **`exec` return shape.** 09 §5.1 gives `exec(stores, sql, params?)` without a return type. Suggested default: `Promise<void>` for DDL and `ch.query`-style reads are left to callers through `stores.ch` directly.

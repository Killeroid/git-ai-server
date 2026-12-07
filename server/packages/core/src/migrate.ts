// Migration runner behind `api migrate` (09 section 3.3, 10 G24; owned by T04).
// Postgres: in-house runner, versions and checksums in public._migrations. ClickHouse: its own small runner,
// versions in <ch_db>._migrations. Both read the plain SQL files of server/migrations from disk.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ClickHouseLogLevel, createClient } from "@clickhouse/client";
import { Kysely, PostgresDialect, sql } from "kysely";
import pg from "pg";
import { z } from "zod";
import { ConfigError, type Config } from "./config.js";
import type { Db } from "./db/index.js";
import type { DB as Database } from "./db/schema.generated.js";
import { AppError } from "./error.js";
import { getLogger } from "./telemetry.js";

/** `server/migrations` next to the built packages (`src/` and `dist/` are the same depth). */
const DEFAULT_MIGRATIONS_DIR = resolve(import.meta.dirname, "../../../migrations");
/** Session-level advisory lock held by `runPostgres` and `ensureLogin` (one database). */
const LOCK_KEY = 8472004;
const FILE_NAME = /^(\d{4})_[a-z0-9_]+\.sql$/;
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const PLATFORM = "platform";
const DEFAULT_AUTHORITY = "https://login.microsoftonline.com";

export interface MigrationFile {
  version: number;
  /** The file name, for example `0401_init.sql`. */
  name: string;
  sql: string;
  /** Lowercase hex sha256 of the file bytes. */
  checksum: string;
}

export interface RenderedMigration {
  version: number;
  name: string;
  statements: string[];
}

/** The placeholders of the ClickHouse files (`{{CH_DB}}`, `{{PG_HOST}}`, ...). */
export interface ChVars {
  ch_db: string;
  ch_quarantine_db: string;
  pg_host: string;
  pg_port: number;
  pg_user: string;
  pg_password: string;
  pg_db: string;
}

export type LoginRole = "gitai_app_rw" | "gitai_dict_reader";

function failure(message: string): AppError {
  return AppError.coded(500, "internal", message);
}

/** Reads and orders the `NNNN_name.sql` files of `<dir>/<store>`; a malformed name or a duplicate prefix is an error. */
export async function loadMigrations(
  dir: string,
  store: "postgres" | "clickhouse",
): Promise<MigrationFile[]> {
  const folder = join(dir, store);
  let names: string[];
  try {
    names = (await readdir(folder)).filter((n) => n.endsWith(".sql"));
  } catch (e) {
    throw AppError.coded(500, "internal", `cannot read migrations folder ${folder}: ${errorText(e)}`);
  }
  const files: MigrationFile[] = [];
  for (const name of names) {
    const m = FILE_NAME.exec(name);
    if (m === null) {
      throw failure(`migration file name ${name} does not match NNNN_description.sql`);
    }
    const bytes = await readFile(join(folder, name));
    files.push({
      version: Number(m[1]),
      name,
      sql: bytes.toString("utf8"),
      checksum: createHash("sha256").update(bytes).digest("hex"),
    });
  }
  files.sort((a, b) => a.version - b.version);
  for (let i = 1; i < files.length; i++) {
    if (files[i]?.version === files[i - 1]?.version) {
      throw failure(`two ${store} migrations share the number ${String(files[i]?.version).padStart(4, "0")}`);
    }
  }
  return files;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

function pgCode(e: unknown): string | null {
  if (typeof e === "object" && e !== null && "code" in e && typeof e.code === "string") {
    return e.code;
  }
  return null;
}

// ---- Postgres -----------------------------------------------------------------------------------------------

/**
 * Applies the pending files of `<migrations_dir>/postgres` in order. Each file runs together with its
 * `public._migrations` row in one transaction. An applied file whose checksum changed is refused before anything runs.
 */
export async function runPostgres(
  db: Db,
  migrations_dir: string = DEFAULT_MIGRATIONS_DIR,
): Promise<{ applied: string[] }> {
  const files = await loadMigrations(migrations_dir, "postgres");
  const log = getLogger();
  const applied: string[] = [];
  await db.connection().execute(async (conn) => {
    await sql`SELECT pg_advisory_lock(${sql.lit(LOCK_KEY)})`.execute(conn);
    try {
      await sql`CREATE TABLE IF NOT EXISTS public._migrations (
        version int PRIMARY KEY, name text NOT NULL, checksum text NOT NULL,
        applied_at timestamptz NOT NULL DEFAULT now())`.execute(conn);
      const rows = await sql<{
        version: number;
        checksum: string;
      }>`SELECT version, checksum FROM public._migrations`.execute(conn);
      const done = new Map(rows.rows.map((r) => [r.version, r.checksum]));
      for (const file of files) {
        const recorded = done.get(file.version);
        if (recorded !== undefined && recorded !== file.checksum) {
          throw failure(`migration ${file.name} was changed after it was applied (checksum differs)`);
        }
      }
      for (const file of files) {
        if (done.has(file.version)) {
          continue;
        }
        await conn.transaction().execute(async (tx) => {
          await sql.raw(file.sql).execute(tx);
          await sql`INSERT INTO public._migrations (version, name, checksum)
            VALUES (${file.version}, ${file.name}, ${file.checksum})`.execute(tx);
        });
        applied.push(file.name);
        log.info({ org_id: PLATFORM, store: "postgres", migration: file.name }, "migration applied");
      }
    } finally {
      await sql`SELECT pg_advisory_unlock(${sql.lit(LOCK_KEY)})`.execute(conn);
    }
  });
  return { applied };
}

/**
 * Creates or updates the login `user` (password included, so re-running rotates it) and makes it a member of
 * `member_of`. The statements are built by Postgres with `format(%I, %L)`. Refuses the migration user itself.
 */
export async function ensureLogin(
  db: Db,
  user: string,
  password: string,
  member_of: LoginRole,
): Promise<void> {
  const allowed: readonly string[] = ["gitai_app_rw", "gitai_dict_reader"];
  if (!allowed.includes(member_of)) {
    throw failure("a login can only join gitai_app_rw or gitai_dict_reader");
  }
  // Roles are cluster-wide but the advisory lock is per database, so two migrations on different databases can
  // collide on the same role ("tuple concurrently updated", XX000). The work is idempotent: retry with a back-off.
  for (let attempt = 1; ; attempt++) {
    try {
      await ensureLoginOnce(db, user, password, member_of);
      return;
    } catch (e) {
      const concurrent =
        pgCode(e) === "XX000" && e instanceof Error && e.message.includes("concurrently updated");
      if (!concurrent || attempt >= LOGIN_ATTEMPTS) {
        throw e;
      }
      await new Promise((r) => setTimeout(r, 50 * attempt + Math.floor(Math.random() * 50)));
    }
  }
}

const LOGIN_ATTEMPTS = 8;

async function ensureLoginOnce(db: Db, user: string, password: string, member_of: LoginRole): Promise<void> {
  await db.connection().execute(async (conn) => {
    await sql`SELECT pg_advisory_lock(${sql.lit(LOCK_KEY)})`.execute(conn);
    try {
      const me = await sql<{ name: string }>`SELECT current_user::text AS name`.execute(conn);
      if (me.rows[0]?.name === user) {
        throw failure("ensureLogin refuses the migration user: altering its password would lock out migrate");
      }
      const build = async (template: string): Promise<string> => {
        const r = await sql<{
          stmt: string;
        }>`SELECT format(${template}::text, ${user}::text, ${password}::text) AS stmt`.execute(conn);
        const stmt = r.rows[0]?.stmt;
        if (stmt === undefined) {
          throw failure("format() returned no row");
        }
        return stmt;
      };
      const alter = "ALTER ROLE %I WITH LOGIN PASSWORD %L";
      const exists = await sql<{ n: number }>`SELECT 1 AS n FROM pg_roles WHERE rolname = ${user}`.execute(
        conn,
      );
      if (exists.rows.length > 0) {
        await sql.raw(await build(alter)).execute(conn);
      } else {
        const create = await build("CREATE ROLE %I LOGIN PASSWORD %L NOSUPERUSER NOCREATEROLE NOCREATEDB");
        try {
          await sql.raw(create).execute(conn);
        } catch (e) {
          // Roles are cluster-wide; another database's migration may have created it just now.
          if (pgCode(e) !== "42710" && pgCode(e) !== "23505") {
            throw e;
          }
          await sql.raw(await build(alter)).execute(conn);
        }
      }
      const grant = await sql<{
        stmt: string;
      }>`SELECT format('GRANT %I TO %I', ${member_of}::text, ${user}::text) AS stmt`.execute(conn);
      const stmt = grant.rows[0]?.stmt;
      if (stmt === undefined) {
        throw failure("format() returned no row");
      }
      await sql.raw(stmt).execute(conn);
    } finally {
      await sql`SELECT pg_advisory_unlock(${sql.lit(LOCK_KEY)})`.execute(conn);
    }
  });
}

// ---- ClickHouse ---------------------------------------------------------------------------------------------

function urlParts(raw: string): URL {
  try {
    return new URL(raw);
  } catch {
    throw failure("DATABASE_URL is not a valid URL");
  }
}

/** The values for the ClickHouse placeholders: dictionary login from `CLICKHOUSE_PG_*`, never the `DATABASE_URL` login. */
export function chVarsFromConfig(config: Config): ChVars {
  const u = urlParts(config.database_url.reveal());
  const local = u.hostname === "localhost" || u.hostname === "127.0.0.1";
  const host = local ? "postgres" : u.hostname;
  return {
    ch_db: config.clickhouse_db,
    ch_quarantine_db: "otel_quarantine",
    pg_host: config.clickhouse_pg_host ?? host,
    // A localhost URL is the host's view of the compose stack (a published, possibly shifted port, STACK_ID); ClickHouse
    // reaches Postgres inside the compose network, on its own port.
    pg_port: local || u.port === "" ? 5432 : Number(u.port),
    pg_user: config.clickhouse_pg_user,
    pg_password: config.clickhouse_pg_password.reveal(),
    pg_db: decodeURIComponent(u.pathname.replace(/^\//, "")),
  };
}

/** Escapes a value for a single-quoted ClickHouse string literal. */
function quoteEscape(v: string): string {
  return v.replaceAll("\\", "\\\\").replaceAll("'", "\\'");
}

/** Replaces every `{{NAME}}`; an unknown name is an error. The database names are checked as identifiers. */
export function renderPlaceholders(text: string, vars: ChVars): string {
  for (const db of [vars.ch_db, vars.ch_quarantine_db]) {
    if (!IDENTIFIER.test(db)) {
      throw failure(`${db} is not a valid ClickHouse database name`);
    }
  }
  if (!Number.isInteger(vars.pg_port) || vars.pg_port < 1 || vars.pg_port > 65535) {
    throw failure("the Postgres port for the dictionaries is not a valid port");
  }
  for (const [name, v] of [
    ["PG_HOST", vars.pg_host],
    ["PG_USER", vars.pg_user],
    ["PG_PASSWORD", vars.pg_password],
    ["PG_DB", vars.pg_db],
  ] as const) {
    if (/[\r\n]/.test(v)) {
      throw failure(
        `the value for {{${name}}} contains a line break, which a ClickHouse migration cannot carry`,
      );
    }
  }
  const values: Record<string, string> = {
    CH_DB: vars.ch_db,
    CH_QUARANTINE_DB: vars.ch_quarantine_db,
    PG_HOST: quoteEscape(vars.pg_host),
    PG_PORT: String(vars.pg_port),
    PG_USER: quoteEscape(vars.pg_user),
    PG_PASSWORD: quoteEscape(vars.pg_password),
    PG_DB: quoteEscape(vars.pg_db),
  };
  return text.replace(/\{\{([A-Za-z0-9_]+)\}\}/g, (_m, name: string) => {
    const v = Object.hasOwn(values, name) ? values[name] : undefined;
    if (v === undefined) {
      throw failure(`unknown placeholder {{${name}}} in a ClickHouse migration`);
    }
    return v;
  });
}

/**
 * Reads one line of a ClickHouse file and returns the code before a trailing `--` comment (a backslash escapes the next
 * character inside single quotes). The splitter below is line-based, as the task specifies, so anything it cannot split
 * correctly is refused with an error that names the line number and never quotes the text (it may hold a password):
 * a single-quoted string that continues on the next line, a block comment, and a `;` followed by more code on the same line.
 */
function scanLine(line: string, number: number): string {
  let quoted = false;
  let code = line;
  const semicolons: number[] = [];
  for (let i = 0; i < line.length; i++) {
    const c = line[i];
    if (quoted && c === "\\") {
      i++;
    } else if (c === "'") {
      quoted = !quoted;
    } else if (!quoted && c === "-" && line[i + 1] === "-") {
      code = line.slice(0, i);
      break;
    } else if (!quoted && c === "/" && line[i + 1] === "*") {
      throw failure(
        `line ${String(number)} of a ClickHouse migration has a block comment, which is not supported`,
      );
    } else if (!quoted && c === ";") {
      semicolons.push(i);
    }
  }
  if (quoted && code === line) {
    throw failure(
      `line ${String(number)} of a ClickHouse migration has a string that continues on the next line, which is not supported`,
    );
  }
  const end = code.trimEnd().length - 1;
  if (semicolons.some((p) => p < end)) {
    throw failure(
      `line ${String(number)} of a ClickHouse migration has code after a ';', which is not supported`,
    );
  }
  return code;
}

/**
 * Splits a ClickHouse file into statements. A statement ends at a line whose text, once a trailing `--` comment is
 * cut, ends with `;`. Comment-only lines are skipped and the `;` is dropped. The last statement must end with `;`.
 * Limits (each is an error, see scanLine): no multi-line string literals, no block comments, one statement end per line.
 */
export function splitStatements(text: string): string[] {
  const statements: string[] = [];
  let current: string[] = [];
  for (const [index, raw] of text.split("\n").entries()) {
    const line = scanLine(raw, index + 1).trimEnd();
    if (line.trim() === "") {
      continue;
    }
    if (line.endsWith(";")) {
      current.push(line.slice(0, -1));
      const statement = current.join("\n").trim();
      if (statement !== "") {
        statements.push(statement);
      }
      current = [];
    } else {
      current.push(line);
    }
  }
  if (current.length > 0) {
    throw failure("the last statement of a ClickHouse migration does not end with ';'");
  }
  return statements;
}

/** Replaces every occurrence of each non-empty secret with `***`. */
export function maskSecrets(text: string, secrets: readonly string[]): string {
  return secrets.filter((v) => v !== "").reduce((t, v) => t.replaceAll(v, "***"), text);
}

/** The rendered, split statements per file. */
export function renderClickhouse(files: MigrationFile[], vars: ChVars): RenderedMigration[] {
  return files.map((f) => ({
    version: f.version,
    name: f.name,
    statements: splitStatements(renderPlaceholders(f.sql, vars)),
  }));
}

const appliedVersions = z.array(z.object({ version: z.number() }));

/** Applies the pending files of `<migrations_dir>/clickhouse` (default: `config.migrations_dir`) in order. */
export async function runClickhouse(
  config: Config,
  vars: ChVars,
  migrations_dir: string = config.migrations_dir,
): Promise<{ applied: string[] }> {
  const rendered = renderClickhouse(await loadMigrations(migrations_dir, "clickhouse"), vars);
  const log = getLogger();
  const applied: string[] = [];
  const client = createClient({
    url: config.clickhouse_url,
    username: config.clickhouse_user,
    password: config.clickhouse_password.reveal(),
    // The client's own logger prints failed statements, which hold the rendered dictionary password.
    log: { level: ClickHouseLogLevel.OFF },
  });
  const table = `${vars.ch_db}._migrations`;
  let current = "";
  try {
    await client.command({ query: `CREATE DATABASE IF NOT EXISTS ${vars.ch_db}` });
    await client.command({
      query: `CREATE TABLE IF NOT EXISTS ${table} (version UInt32, name String, applied_at DateTime64(3, 'UTC'))
        ENGINE = MergeTree ORDER BY version`,
    });
    const rows = await client.query({ query: `SELECT version FROM ${table}`, format: "JSONEachRow" });
    const done = new Set(appliedVersions.parse(await rows.json()).map((r) => r.version));
    for (const file of rendered) {
      if (done.has(file.version)) {
        continue;
      }
      current = file.name;
      for (const statement of file.statements) {
        await client.command({ query: statement });
      }
      await client.command({
        query: `INSERT INTO ${table} (version, name, applied_at) SELECT {version:UInt32}, {name:String}, now64(3)`,
        query_params: { version: file.version, name: file.name },
      });
      applied.push(file.name);
      log.info({ org_id: PLATFORM, store: "clickhouse", migration: file.name }, "migration applied");
    }
  } catch (e) {
    // A server message can quote part of a rendered statement, which holds the dictionary password (raw and escaped).
    const safe = maskSecrets(errorText(e), [
      vars.pg_password,
      quoteEscape(vars.pg_password),
      config.clickhouse_password.reveal(),
    ]);
    throw failure(`clickhouse migration ${current === "" ? "setup" : current} failed: ${safe}`);
  } finally {
    await client.close();
  }
  return { applied };
}

// ---- The default org ----------------------------------------------------------------------------------------

/** Lowercase, every run of non-alphanumeric characters becomes one `-`, dashes trimmed: `Acme (test)` is `acme-test`. */
export function slugFromName(name: string): string {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  if (slug === "") {
    throw failure("ORG_NAME must contain a letter or a digit");
  }
  return slug;
}

/** Upserts the default org (name only on conflict, so the slug stays stable) and, with Entra set, `entra-default`. */
async function seedDefaultOrg(db: Db, config: Config): Promise<void> {
  const tenant = config.entra_tenant_id;
  await db
    .insertInto("orgs")
    .values({
      id: config.default_org_id,
      name: config.org_name,
      slug: slugFromName(config.org_name),
      is_default: true,
      directory_source: tenant === null ? "manual" : "entra",
    })
    .onConflict((oc) => oc.column("id").doUpdateSet({ name: config.org_name }))
    .execute();
  const clientId = config.entra_client_id;
  if (tenant !== null && clientId !== null) {
    // ENTRA_AUTHORITY_URL is the full issuer URL (T03 task file, .env.example); see docs/questions/T04-q2.md.
    const issuer = (config.entra_authority_url ?? `${DEFAULT_AUTHORITY}/${tenant}/v2.0`).replace(/\/+$/, "");
    await db
      .insertInto("oidc_providers")
      .values({
        id: "entra-default",
        name: "Microsoft Entra ID",
        issuer_url: issuer,
        client_id: clientId,
      })
      .onConflict((oc) => oc.column("id").doUpdateSet({ issuer_url: issuer, client_id: clientId }))
      .execute();
    await db
      .updateTable("orgs")
      .set({ oidc_provider_id: "entra-default" })
      .where("id", "=", config.default_org_id)
      .where("oidc_provider_id", "is", null)
      .execute();
  }
}

/** Opens a pool for the schema-owner login. */
function ownerDb(config: Config): Db {
  const owner = config.migrate_database_url;
  if (owner === null) {
    throw new ConfigError(["MIGRATE_DATABASE_URL"], []);
  }
  const pool = new pg.Pool({ connectionString: owner.reveal(), max: 2, connectionTimeoutMillis: 5000 });
  pool.on("error", (e) => {
    getLogger().error({ org_id: PLATFORM, err: e.message }, "postgres pool error");
  });
  return new Kysely<Database>({ dialect: new PostgresDialect({ pool }) });
}

/** The least-privilege ClickHouse users (OTL-010, CHU1): login name, password from the config, grants. */
function clickhouseUsers(
  config: Config,
  vars: ChVars,
): { user: string; password: string | null; grants: string[] }[] {
  const main = vars.ch_db;
  return [
    {
      // write-only: the scrub views that its inserts trigger run as their definer (migration 0403)
      user: "gitai_collector",
      password: config.clickhouse_collector_password?.reveal() ?? null,
      grants: [
        `GRANT INSERT ON ${main}_landing.* TO gitai_collector`,
        `GRANT INSERT ON ${vars.ch_quarantine_db}.* TO gitai_collector`,
      ],
    },
    {
      user: "gitai_worker",
      password: config.clickhouse_worker_password?.reveal() ?? null,
      grants: [
        `GRANT SELECT, INSERT, ALTER DELETE, ALTER UPDATE, dictGet ON ${main}.* TO gitai_worker`,
        "GRANT gitai_quarantine_admin TO gitai_worker",
      ],
    },
    {
      user: "gitai_api",
      password: config.clickhouse_api_password?.reveal() ?? null,
      grants: [`GRANT SELECT, INSERT, ALTER DELETE, ALTER UPDATE, dictGet ON ${main}.* TO gitai_api`],
    },
  ];
}

/**
 * Creates (or updates the password of) the ClickHouse users `gitai_collector`, `gitai_worker` and `gitai_api` and
 * grants them what their component needs, for every user whose `CLICKHOUSE_*_PASSWORD` is set. Needs the migration
 * user's access management and runs after the ClickHouse migrations (the role `gitai_quarantine_admin` exists). The
 * password goes to the server as a sha256 hash. On Azure the users come from the ClickHouseInstallation (09 G50):
 * no password is set there and this does nothing. Running it again changes nothing.
 */
export async function provisionClickhouseUsers(config: Config, vars: ChVars): Promise<string[]> {
  const done: string[] = [];
  const client = createClient({
    url: config.clickhouse_url,
    username: config.clickhouse_user,
    password: config.clickhouse_password.reveal(),
    log: { level: ClickHouseLogLevel.OFF },
  });
  try {
    for (const { user, password, grants } of clickhouseUsers(config, vars)) {
      if (password === null) {
        continue;
      }
      const hash = createHash("sha256").update(password).digest("hex");
      await client.command({
        query: `CREATE USER IF NOT EXISTS ${user} IDENTIFIED WITH sha256_hash BY '${hash}'`,
      });
      await client.command({ query: `ALTER USER ${user} IDENTIFIED WITH sha256_hash BY '${hash}'` });
      for (const grant of grants) {
        await client.command({ query: grant });
      }
      done.push(user);
      getLogger().info({ org_id: PLATFORM, store: "clickhouse", user }, "clickhouse user ensured");
    }
  } catch (e) {
    // A server message can quote the IDENTIFIED WITH statement (the hash) or the login password: mask both, keep one line.
    const secrets = clickhouseUsers(config, vars).flatMap(({ password }) =>
      password === null ? [] : [password, createHash("sha256").update(password).digest("hex")],
    );
    const safe = maskSecrets(errorText(e), [config.clickhouse_password.reveal(), ...secrets]);
    throw failure(`clickhouse user provisioning failed: ${safe.split("\n")[0] ?? ""}`);
  } finally {
    await client.close();
  }
  return done;
}

function loginOf(url: string): { user: string; password: string } {
  const u = urlParts(url);
  return { user: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
}

/**
 * `api migrate`: Postgres migrations, the runtime and dictionary logins, ClickHouse migrations, the default org.
 * Needs `MIGRATE_DATABASE_URL`. Running it again changes nothing.
 */
export async function run(config: Config): Promise<void> {
  const db = ownerDb(config);
  try {
    await runPostgres(db, config.migrations_dir);
    const runtime = loginOf(config.database_url.reveal());
    await ensureLogin(db, runtime.user, runtime.password, "gitai_app_rw");
    await ensureLogin(
      db,
      config.clickhouse_pg_user,
      config.clickhouse_pg_password.reveal(),
      "gitai_dict_reader",
    );
    const chVars = chVarsFromConfig(config);
    await runClickhouse(config, chVars);
    await provisionClickhouseUsers(config, chVars);
    await seedDefaultOrg(db, config);
    getLogger().info({ org_id: PLATFORM, default_org: config.default_org_id }, "migrate done");
  } finally {
    await db.destroy();
  }
}

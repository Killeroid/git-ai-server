import { resolve } from "node:path";
import { z } from "zod";
import type { Uuid } from "./ids.js";

export type AppEnv = "dev" | "test" | "prod";

/** A value that never shows up in a log line, `JSON.stringify` or `util.inspect`; read it with `reveal()`. */
export class Secret<T> {
  readonly #value: T;

  constructor(value: T) {
    this.#value = value;
  }

  reveal(): T {
    return this.#value;
  }

  toJSON(): "***" {
    return "***";
  }

  toString(): "***" {
    return "***";
  }

  [Symbol.for("nodejs.util.inspect.custom")](): "***" {
    return "***";
  }
}

export class ConfigError extends Error {
  readonly missing: string[];
  readonly invalid: { name: string; reason: string }[];

  constructor(missing: string[], invalid: { name: string; reason: string }[]) {
    super(
      missing.length > 0
        ? `missing ${missing.join(", ")}`
        : `invalid ${invalid.map((i) => `${i.name}: ${i.reason}`).join("; ")}`,
    );
    this.name = "ConfigError";
    this.missing = missing;
    this.invalid = invalid;
  }
}

/** Every environment variable the api or worker reads (09 section 7 and section 10 F2, G33 to G35), parsed once. */
export interface Config {
  app_env: AppEnv;
  public_base_url: string;
  default_org_id: Uuid;
  org_name: string;
  log_level: string;
  database_url: Secret<string>;
  migrate_database_url: Secret<string> | null;
  clickhouse_url: string;
  clickhouse_user: string;
  clickhouse_password: Secret<string>;
  clickhouse_db: string;
  clickhouse_pg_host: string | null;
  clickhouse_pg_user: string;
  clickhouse_pg_password: Secret<string>;
  /** Passwords of the least-privilege ClickHouse users `api migrate` creates (OTL-010, CHU1); null: it creates none. */
  clickhouse_collector_password: Secret<string> | null;
  clickhouse_worker_password: Secret<string> | null;
  clickhouse_api_password: Secret<string> | null;
  blob_account_url: string | null;
  blob_connection_string: Secret<string> | null;
  blob_container_raw: string;
  blob_container_cas: string;
  blob_container_backups: string;
  blob_container_cache: string;
  blob_container_downloads: string;
  entra_tenant_id: string | null;
  entra_client_id: string | null;
  entra_client_secret: Secret<string> | null;
  entra_admin_group_id: string | null;
  entra_manager_group_id: string | null;
  entra_team_group_prefix: string | null;
  entra_claude_licence_group_id: string | null;
  entra_authority_url: string | null;
  graph_api_url: string;
  entra_platform_superuser_group_id: string | null;
  entra_platform_operator_group_id: string | null;
  entra_platform_analyst_group_id: string | null;
  platform_data_access: "full" | "none";
  platform_superuser_emails: string[];
  secrets_encryption_key: Secret<Buffer>;
  secrets_encryption_key_previous: Secret<Buffer> | null;
  smtp_url: Secret<string> | null;
  email_from: string | null;
  dev_auth: boolean;
  /** `PLATFORM_EMAIL_CODE_DISABLED` (ADM1): the deployment-wide kill switch of email-code sign-in; default false. */
  platform_email_code_disabled: boolean;
  oauth_token_signing_secret: Secret<string> | null;
  github_app_id: number | null;
  github_app_private_key_path: string | null;
  github_webhook_secret: Secret<string> | null;
  github_api_url: string;
  github_graphql_url: string;
  github_git_url_template: string;
  github_oauth_client_id: string | null;
  github_oauth_client_secret: Secret<string> | null;
  github_oauth_base_url: string;
  github_saml_token: Secret<string> | null;
  github_org_login: string | null;
  github_enterprise_slug: string | null;
  cube_url: string | null;
  cube_api_secret: Secret<string> | null;
  otel_authenticator: "proxy" | "oidc" | "shared";
  otel_proxy_token: Secret<string> | null;
  otel_collector_url: string;
  otel_shared_token: Secret<string> | null;
  otel_jwt_private_key_path: string | null;
  otel_token_ttl_seconds: number;
  mirror_root: string;
  gitai_bin: string;
  migrations_dir: string;
  client_config_dir: string;
  otel_allowlist_path: string;
  gitai_service_api_key: Secret<string> | null;
  gitai_pinned_version: string | null;
  worker_concurrency: number;
}

export function testClockEnabled(config: Config): boolean {
  return config.app_env === "test";
}

type Env = Record<string, string | undefined>;

/** `server/migrations` next to the built packages (09 section 7, MIGRATIONS_DIR); the image copies it. */
const DEFAULT_MIGRATIONS_DIR = resolve(import.meta.dirname, "../../../migrations");

const APP_ENVS = ["dev", "test", "prod"] as const;
const DATA_ACCESS = ["full", "none"] as const;
const AUTHENTICATORS = ["proxy", "oidc", "shared"] as const;
const guidSchema = z.guid();
const positiveIntSchema = z.string().regex(/^[1-9]\d{0,15}$/);
const base64KeySchema = z.string().regex(/^[A-Za-z0-9+/]{43}=$/); // base64 of 32 bytes

/** The login name inside a Postgres URL, or null when the URL does not parse. */
function urlUser(url: string): string | null {
  try {
    return decodeURIComponent(new URL(url).username);
  } catch {
    return null;
  }
}

/** Reads variables one by one and records what is missing or invalid; the caller throws once at the end. */
class Reader {
  readonly missing: string[] = [];
  readonly invalid: { name: string; reason: string }[] = [];
  readonly prod: boolean;
  readonly #env: Env;

  constructor(env: Env, prod: boolean) {
    this.#env = env;
    this.prod = prod;
  }

  /** The value, with the empty string counting as unset. */
  raw(name: string): string | undefined {
    const v = this.#env[name];
    return v === undefined || v === "" ? undefined : v;
  }

  fail(name: string, reason: string): void {
    this.invalid.push({ name, reason });
  }

  required(name: string): string {
    const v = this.raw(name);
    if (v === undefined) {
      this.missing.push(name);
      return "";
    }
    return v;
  }

  /** Optional everywhere; `inProd` makes it required when `APP_ENV=prod`. */
  optional(name: string, inProd = false): string | null {
    const v = this.raw(name);
    if (v === undefined && inProd && this.prod) {
      this.missing.push(name);
    }
    return v ?? null;
  }

  withDefault(name: string, fallback: string): string {
    return this.raw(name) ?? fallback;
  }

  secret(name: string, inProd = false): Secret<string> | null {
    const v = this.optional(name, inProd);
    return v === null ? null : new Secret(v);
  }

  requiredSecret(name: string): Secret<string> {
    return new Secret(this.required(name));
  }

  enumValue<T extends string>(name: string, options: readonly T[], fallback: T, required = false): T {
    const v = required ? this.required(name) : this.raw(name);
    if (v === undefined || v === "") {
      return fallback;
    }
    const found = options.find((o) => o === v);
    if (found === undefined) {
      this.fail(name, `must be one of ${options.join(", ")}`);
      return fallback;
    }
    return found;
  }

  positiveInt(name: string, fallback: number): number {
    const v = this.raw(name);
    if (v === undefined) {
      return fallback;
    }
    if (!positiveIntSchema.safeParse(v).success) {
      this.fail(name, "must be a positive integer");
      return fallback;
    }
    return Number(v);
  }

  optionalPositiveInt(name: string, inProd: boolean): number | null {
    return this.optional(name, inProd) === null ? null : this.positiveInt(name, 0);
  }

  /** A 32-byte key as base64 (`SECRETS_ENCRYPTION_KEY`). */
  key(name: string, required: boolean): Secret<Buffer> | null {
    const v = required ? this.required(name) : this.raw(name);
    if (v === undefined || v === "") {
      return null;
    }
    if (!base64KeySchema.safeParse(v).success || Buffer.from(v, "base64").length !== 32) {
      this.fail(name, "must be base64 of exactly 32 bytes");
      return null;
    }
    return new Secret(Buffer.from(v, "base64"));
  }

  /** Variables that must all be set or all unset (prod only); the first name carries the error. */
  allOrNone(names: string[]): void {
    if (!this.prod) {
      return;
    }
    const set = names.filter((n) => this.raw(n) !== undefined).length;
    const first = names[0];
    if (set > 0 && set < names.length && first !== undefined) {
      this.fail(first, "set all or none");
    }
  }
}

/**
 * Reads the configuration from `env` (default `process.env`). Throws `ConfigError`: `missing` lists every
 * missing variable in 09 section 7 order and, when any is missing, nothing else is reported; otherwise
 * `invalid` lists every invalid variable (09 section 10 G32 item 8, T03 task file).
 */
export function loadConfig(env: Env = process.env): Config {
  const prod = env.APP_ENV === "prod";
  const r = new Reader(env, prod);

  const app_env = r.enumValue<AppEnv>("APP_ENV", APP_ENVS, "dev", true);
  const public_base_url = r.required("PUBLIC_BASE_URL");
  if (public_base_url !== "" && !public_base_url.startsWith("https://")) {
    r.fail("PUBLIC_BASE_URL", "must start with https://");
  }
  const default_org_id = r.required("ORG_ID");
  if (default_org_id !== "" && !guidSchema.safeParse(default_org_id).success) {
    r.fail("ORG_ID", "must be a UUID");
  }
  const org_name = r.required("ORG_NAME");
  const log_level = r.withDefault("LOG_LEVEL", "info");
  const platform_data_access = r.enumValue("PLATFORM_DATA_ACCESS", DATA_ACCESS, "full");
  const entra_platform_superuser_group_id = r.optional("ENTRA_PLATFORM_SUPERUSER_GROUP_ID");
  const entra_platform_operator_group_id = r.optional("ENTRA_PLATFORM_OPERATOR_GROUP_ID");
  const entra_platform_analyst_group_id = r.optional("ENTRA_PLATFORM_ANALYST_GROUP_ID");
  const platform_superuser_emails = (r.raw("PLATFORM_SUPERUSER_EMAILS") ?? "")
    .split(",")
    .map((e) => e.trim().toLowerCase())
    .filter((e) => e !== "");
  if (prod && platform_superuser_emails.length === 0 && entra_platform_superuser_group_id === null) {
    r.missing.push("ENTRA_PLATFORM_SUPERUSER_GROUP_ID", "PLATFORM_SUPERUSER_EMAILS");
  }
  const secrets_encryption_key = r.key("SECRETS_ENCRYPTION_KEY", true) ?? new Secret(Buffer.alloc(32));
  const secrets_encryption_key_previous = r.key("SECRETS_ENCRYPTION_KEY_PREVIOUS", false);
  const smtp_url = r.secret("SMTP_URL");
  const email_from = r.optional("EMAIL_FROM");
  r.allOrNone(["SMTP_URL", "EMAIL_FROM"]);

  const database_url = r.requiredSecret("DATABASE_URL");
  const migrate_database_url = r.secret("MIGRATE_DATABASE_URL");
  const clickhouse_url = r.required("CLICKHOUSE_URL");
  const clickhouse_user = r.required("CLICKHOUSE_USER");
  const clickhouse_password = r.requiredSecret("CLICKHOUSE_PASSWORD");
  const clickhouse_db = r.withDefault("CLICKHOUSE_DB", "gitai");
  const clickhouse_pg_user = r.required("CLICKHOUSE_PG_USER");
  const clickhouse_pg_password = r.requiredSecret("CLICKHOUSE_PG_PASSWORD");
  const clickhouse_pg_host = r.optional("CLICKHOUSE_PG_HOST");
  const clickhouse_collector_password = r.secret("CLICKHOUSE_COLLECTOR_PASSWORD");
  const clickhouse_worker_password = r.secret("CLICKHOUSE_WORKER_PASSWORD");
  const clickhouse_api_password = r.secret("CLICKHOUSE_API_PASSWORD");
  // Prod with users provisioned by `api migrate`: all three are set, and none is its login name (the dev default) or `gitai`.
  // On Azure none is set: the ClickHouseInstallation defines the users (09 G50) and migrate creates none.
  const chUserNames = ["gitai_collector", "gitai_worker", "gitai_api"];
  r.allOrNone(["CLICKHOUSE_COLLECTOR_PASSWORD", "CLICKHOUSE_WORKER_PASSWORD", "CLICKHOUSE_API_PASSWORD"]);
  if (prod) {
    [clickhouse_collector_password, clickhouse_worker_password, clickhouse_api_password].forEach((p, i) => {
      const login = chUserNames[i];
      if (p !== null && login !== undefined && (p.reveal() === login || p.reveal() === "gitai")) {
        r.fail(
          `CLICKHOUSE_${login.slice(6).toUpperCase()}_PASSWORD`,
          "must not be the default or the login name",
        );
      }
    });
  }

  const blob_account_url = r.optional("BLOB_ACCOUNT_URL");
  const blob_connection_string = r.secret("BLOB_CONNECTION_STRING");
  if ((blob_account_url === null) === (blob_connection_string === null)) {
    r.fail("BLOB_*", "set exactly one of BLOB_ACCOUNT_URL and BLOB_CONNECTION_STRING");
  }
  const blob_container_raw = r.withDefault("BLOB_CONTAINER_RAW", "raw");
  const blob_container_cas = r.withDefault("BLOB_CONTAINER_CAS", "cas");
  const blob_container_backups = r.withDefault("BLOB_CONTAINER_BACKUPS", "backups");
  const blob_container_cache = r.withDefault("BLOB_CONTAINER_CACHE", "cache");
  const blob_container_downloads = r.withDefault("BLOB_CONTAINER_DOWNLOADS", "downloads");

  const entra_tenant_id = r.optional("ENTRA_TENANT_ID");
  const entra_client_id = r.optional("ENTRA_CLIENT_ID");
  const entra_client_secret = r.secret("ENTRA_CLIENT_SECRET");
  r.allOrNone(["ENTRA_TENANT_ID", "ENTRA_CLIENT_ID", "ENTRA_CLIENT_SECRET"]);
  const entra_admin_group_id = r.optional("ENTRA_ADMIN_GROUP_ID");
  const entra_manager_group_id = r.optional("ENTRA_MANAGER_GROUP_ID");
  const entra_team_group_prefix = r.optional("ENTRA_TEAM_GROUP_PREFIX");
  const entra_claude_licence_group_id = r.optional("ENTRA_CLAUDE_LICENCE_GROUP_ID");
  const entra_authority_url = r.optional("ENTRA_AUTHORITY_URL");
  const graph_api_url = r.withDefault("GRAPH_API_URL", "https://graph.microsoft.com/v1.0");

  // Case-insensitive, so a mistyped DEV_AUTH=TRUE counts as enabled (fail safe in prod).
  const dev_auth = ["1", "true"].includes((r.raw("DEV_AUTH") ?? "").toLowerCase());
  if (prod && dev_auth) {
    r.fail("DEV_AUTH", "must not be enabled in prod");
  }
  const platform_email_code_disabled = ["1", "true"].includes(
    (r.raw("PLATFORM_EMAIL_CODE_DISABLED") ?? "").toLowerCase(),
  );
  const oauth_token_signing_secret = r.secret("OAUTH_TOKEN_SIGNING_SECRET", true);
  if (oauth_token_signing_secret !== null && Buffer.byteLength(oauth_token_signing_secret.reveal()) < 32) {
    r.fail("OAUTH_TOKEN_SIGNING_SECRET", "must be at least 32 bytes");
  }

  const github_app_id = r.optionalPositiveInt("GITHUB_APP_ID", prod);
  const github_app_private_key_path = r.optional("GITHUB_APP_PRIVATE_KEY_PATH", true);
  const github_webhook_secret = r.secret("GITHUB_WEBHOOK_SECRET", true);
  const github_api_url = r.withDefault("GITHUB_API_URL", "https://api.github.com");
  const github_graphql_url = r.withDefault("GITHUB_GRAPHQL_URL", "https://api.github.com/graphql");
  const github_git_url_template = r.withDefault(
    "GITHUB_GIT_URL_TEMPLATE",
    "https://x-access-token:{token}@github.com/{full_name}.git",
  );
  const github_oauth_client_id = r.optional("GITHUB_OAUTH_CLIENT_ID", true);
  const github_oauth_client_secret = r.secret("GITHUB_OAUTH_CLIENT_SECRET", true);
  const github_oauth_base_url = r.withDefault("GITHUB_OAUTH_BASE_URL", "https://github.com");
  const github_saml_token = r.secret("GITHUB_SAML_TOKEN", true);
  const github_org_login = r.optional("GITHUB_ORG_LOGIN", true);
  const github_enterprise_slug = r.optional("GITHUB_ENTERPRISE_SLUG");

  const cube_url = r.optional("CUBE_URL", true);
  const cube_api_secret = r.secret("CUBE_API_SECRET", true);

  const otel_authenticator = r.enumValue("OTEL_AUTHENTICATOR", AUTHENTICATORS, "proxy");
  const otel_proxy_token = r.secret("OTEL_PROXY_TOKEN", otel_authenticator === "proxy");
  if (otel_proxy_token !== null && Buffer.byteLength(otel_proxy_token.reveal()) < 32) {
    r.fail("OTEL_PROXY_TOKEN", "must be at least 32 bytes");
  }
  const otel_collector_url = r.withDefault("OTEL_COLLECTOR_URL", "http://otel-collector:4318");
  const otel_shared_token = r.secret("OTEL_SHARED_TOKEN", otel_authenticator === "shared");
  const otel_jwt_private_key_path = r.optional("OTEL_JWT_PRIVATE_KEY_PATH", true);
  const otel_token_ttl_seconds = r.positiveInt("OTEL_TOKEN_TTL_SECONDS", 3600);

  const mirror_root = r.withDefault("MIRROR_ROOT", "/var/lib/gitai/mirrors");
  const gitai_bin = r.withDefault("GITAI_BIN", "/usr/local/bin/git-ai");
  const migrations_dir = r.withDefault("MIGRATIONS_DIR", DEFAULT_MIGRATIONS_DIR);
  const client_config_dir = r.withDefault("CLIENT_CONFIG_DIR", "/app/deploy/client-config");
  const otel_allowlist_path = r.withDefault(
    "OTEL_ALLOWLIST_PATH",
    "/app/deploy/otel-collector/allowlist.json",
  );
  const gitai_service_api_key = r.secret("GITAI_SERVICE_API_KEY", true);
  const gitai_pinned_version = r.optional("GITAI_PINNED_VERSION", true);
  const worker_concurrency = r.positiveInt("WORKER_CONCURRENCY", 4);

  // Logins must differ (09 section 10 G23, G24).
  const runtimeUser = urlUser(database_url.reveal());
  if (database_url.reveal() !== "" && runtimeUser === null) {
    r.fail("DATABASE_URL", "must be a valid URL");
  }
  if (prod && runtimeUser !== null && clickhouse_pg_user === runtimeUser) {
    r.fail("CLICKHOUSE_PG_USER", "must be a separate read-only login");
  }
  if (migrate_database_url !== null) {
    const owner = urlUser(migrate_database_url.reveal());
    if (owner === null) {
      r.fail("MIGRATE_DATABASE_URL", "must be a valid URL");
    } else if (owner === runtimeUser || owner === clickhouse_pg_user) {
      r.fail("MIGRATE_DATABASE_URL", "must be a separate schema-owner login");
    }
  }

  if (r.missing.length > 0) {
    throw new ConfigError(r.missing, []);
  }
  if (r.invalid.length > 0) {
    throw new ConfigError([], r.invalid);
  }

  return {
    app_env,
    public_base_url,
    default_org_id,
    org_name,
    log_level,
    database_url,
    migrate_database_url,
    clickhouse_url,
    clickhouse_user,
    clickhouse_password,
    clickhouse_db,
    clickhouse_pg_host,
    clickhouse_pg_user,
    clickhouse_pg_password,
    clickhouse_collector_password,
    clickhouse_worker_password,
    clickhouse_api_password,
    blob_account_url,
    blob_connection_string,
    blob_container_raw,
    blob_container_cas,
    blob_container_backups,
    blob_container_cache,
    blob_container_downloads,
    entra_tenant_id,
    entra_client_id,
    entra_client_secret,
    entra_admin_group_id,
    entra_manager_group_id,
    entra_team_group_prefix,
    entra_claude_licence_group_id,
    entra_authority_url,
    graph_api_url,
    entra_platform_superuser_group_id,
    entra_platform_operator_group_id,
    entra_platform_analyst_group_id,
    platform_data_access,
    platform_superuser_emails,
    secrets_encryption_key,
    secrets_encryption_key_previous,
    smtp_url,
    email_from,
    dev_auth,
    platform_email_code_disabled,
    oauth_token_signing_secret,
    github_app_id,
    github_app_private_key_path,
    github_webhook_secret,
    github_api_url,
    github_graphql_url,
    github_git_url_template,
    github_oauth_client_id,
    github_oauth_client_secret,
    github_oauth_base_url,
    github_saml_token,
    github_org_login,
    github_enterprise_slug,
    cube_url,
    cube_api_secret,
    otel_authenticator,
    otel_proxy_token,
    otel_collector_url,
    otel_shared_token,
    otel_jwt_private_key_path,
    otel_token_ttl_seconds,
    mirror_root,
    gitai_bin,
    migrations_dir,
    client_config_dir,
    otel_allowlist_path,
    gitai_service_api_key,
    gitai_pinned_version,
    worker_concurrency,
  };
}

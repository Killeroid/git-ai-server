import { inspect } from "node:util";
import { describe, expect, it } from "vitest";
import { ConfigError, Secret, loadConfig, testClockEnabled } from "./config.js";

const KEY_A = Buffer.alloc(32, 7).toString("base64");

/** Smallest map accepted in `dev` and `test` (09 section 10 G32 item 8, G35). */
const minimal: Record<string, string> = {
  APP_ENV: "test",
  PUBLIC_BASE_URL: "https://x",
  ORG_ID: "01920000-0000-7000-8000-000000000001",
  ORG_NAME: "a",
  SECRETS_ENCRYPTION_KEY: KEY_A,
  DATABASE_URL: "postgres://gitai_app:pw@localhost:5432/gitai",
  CLICKHOUSE_URL: "http://localhost:8123",
  CLICKHOUSE_USER: "gitai",
  CLICKHOUSE_PASSWORD: "gitai",
  CLICKHOUSE_PG_USER: "gitai_dict",
  CLICKHOUSE_PG_PASSWORD: "gitai_dict",
  BLOB_CONNECTION_STRING: "DefaultEndpointsProtocol=http;AccountName=a;AccountKey=k;BlobEndpoint=http://x/a;",
};

/** `minimal` plus every variable that 09 section 10 G32 item 8 makes required in prod. */
const prodMinimal: Record<string, string> = {
  ...minimal,
  APP_ENV: "prod",
  PLATFORM_SUPERUSER_EMAILS: "Root@Example.com, other@example.com",
  GITHUB_APP_ID: "12345",
  GITHUB_APP_PRIVATE_KEY_PATH: "/secrets/app.pem",
  GITHUB_WEBHOOK_SECRET: "whsec",
  GITHUB_OAUTH_CLIENT_ID: "oc",
  GITHUB_OAUTH_CLIENT_SECRET: "os",
  GITHUB_SAML_TOKEN: "saml",
  GITHUB_ORG_LOGIN: "acme",
  CUBE_URL: "http://cube:4000",
  CUBE_API_SECRET: "cube",
  OTEL_PROXY_TOKEN: "p".repeat(40),
  OTEL_JWT_PRIVATE_KEY_PATH: "/secrets/otel.pem",
  OAUTH_TOKEN_SIGNING_SECRET: "s".repeat(40),
  GITAI_SERVICE_API_KEY: "gai_key",
  GITAI_PINNED_VERSION: "v1.7.7",
};

function without(map: Record<string, string>, ...names: string[]): Record<string, string> {
  return Object.fromEntries(Object.entries(map).filter(([k]) => !names.includes(k)));
}

function configError(env: Record<string, string | undefined>): ConfigError {
  try {
    loadConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) {
      return e;
    }
    throw e;
  }
  return expect.unreachable("expected loadConfig to throw");
}

describe("loadConfig", () => {
  // PLT-013
  it("config_minimal_ok", () => {
    const cfg = loadConfig(minimal);
    expect(cfg.app_env).toBe("test");
    expect(cfg.clickhouse_db).toBe("gitai");
    expect(cfg.worker_concurrency).toBe(4);
    expect(cfg.graph_api_url).toBe("https://graph.microsoft.com/v1.0");
    expect(cfg.github_oauth_base_url).toBe("https://github.com");
    expect(cfg.otel_token_ttl_seconds).toBe(3600);
    expect(cfg.otel_authenticator).toBe("proxy");
    expect(cfg.otel_collector_url).toBe("http://otel-collector:4318");
    expect(cfg.platform_data_access).toBe("full");
    expect(cfg.blob_container_raw).toBe("raw");
    expect(cfg.blob_container_downloads).toBe("downloads");
    expect(cfg.database_url.reveal()).toBe(minimal.DATABASE_URL);
    expect(cfg.secrets_encryption_key.reveal().length).toBe(32);
    expect(testClockEnabled(cfg)).toBe(true);
  });

  // PLT-013 AC1
  it("config_missing_required_names_variable", () => {
    const e = configError(without(minimal, "DATABASE_URL"));
    expect(e.missing).toEqual(["DATABASE_URL"]);
    expect(e.invalid).toEqual([]);
    expect(e.message).toBe("missing DATABASE_URL");
  });

  // PLT-013 AC3
  it("config_lists_every_missing_variable", () => {
    const two = configError(without(minimal, "DATABASE_URL", "CLICKHOUSE_URL"));
    expect(two.missing).toEqual(["DATABASE_URL", "CLICKHOUSE_URL"]);
    expect(two.message).toBe("missing DATABASE_URL, CLICKHOUSE_URL");

    const noApp = configError(without(prodMinimal, "GITHUB_APP_ID"));
    expect(noApp.missing).toEqual(["GITHUB_APP_ID"]);

    // Entra is optional as a group (09 section 10 G35); one member alone is invalid, in prod only.
    const partial = configError({ ...prodMinimal, ENTRA_TENANT_ID: "t" });
    expect(partial.missing).toEqual([]);
    expect(partial.invalid).toContainEqual({ name: "ENTRA_TENANT_ID", reason: "set all or none" });
    expect(() => loadConfig({ ...minimal, ENTRA_TENANT_ID: "t" })).not.toThrow();

    const smtp = configError({ ...prodMinimal, SMTP_URL: "smtp://x" });
    expect(smtp.invalid).toContainEqual({ name: "SMTP_URL", reason: "set all or none" });

    const noBootstrap = configError(without(prodMinimal, "PLATFORM_SUPERUSER_EMAILS"));
    expect(noBootstrap.missing).toEqual(["ENTRA_PLATFORM_SUPERUSER_GROUP_ID", "PLATFORM_SUPERUSER_EMAILS"]);
    expect(() =>
      loadConfig({
        ...without(prodMinimal, "PLATFORM_SUPERUSER_EMAILS"),
        ENTRA_PLATFORM_SUPERUSER_GROUP_ID: "g",
      }),
    ).not.toThrow();
  });

  // ORG-025: prod startup needs a platform superuser bootstrap (emails or the Entra group)
  it("config_prod_requires_platform_bootstrap", () => {
    const none = configError(without(prodMinimal, "PLATFORM_SUPERUSER_EMAILS"));
    expect(none.missing).toEqual(["ENTRA_PLATFORM_SUPERUSER_GROUP_ID", "PLATFORM_SUPERUSER_EMAILS"]);
    expect(() => loadConfig({ ...prodMinimal, PLATFORM_SUPERUSER_EMAILS: "a@b.c" })).not.toThrow();
    expect(() =>
      loadConfig({
        ...without(prodMinimal, "PLATFORM_SUPERUSER_EMAILS"),
        ENTRA_PLATFORM_SUPERUSER_GROUP_ID: "g",
      }),
    ).not.toThrow();
    expect(() => loadConfig(without(minimal, "PLATFORM_SUPERUSER_EMAILS"))).not.toThrow(); // dev and test: optional
  });

  it("config_reads_directory_variables", () => {
    const cfg = loadConfig(minimal);
    expect(cfg.client_config_dir).toBe("/app/deploy/client-config");
    expect(cfg.otel_allowlist_path).toBe("/app/deploy/otel-collector/allowlist.json");
    expect(cfg.migrations_dir.endsWith("/server/migrations")).toBe(true);
    const set = loadConfig({
      ...minimal,
      MIGRATIONS_DIR: "/m",
      CLIENT_CONFIG_DIR: "/c",
      OTEL_ALLOWLIST_PATH: "/o.json",
    });
    expect([set.migrations_dir, set.client_config_dir, set.otel_allowlist_path]).toEqual([
      "/m",
      "/c",
      "/o.json",
    ]);
  });

  // ADM1: the email-code kill switch is off by default and case-insensitive
  it("config_platform_email_code_disabled_defaults_false", () => {
    expect(loadConfig({ ...minimal }).platform_email_code_disabled).toBe(false);
    expect(
      loadConfig({ ...minimal, PLATFORM_EMAIL_CODE_DISABLED: "TRUE" }).platform_email_code_disabled,
    ).toBe(true);
    expect(loadConfig({ ...minimal, PLATFORM_EMAIL_CODE_DISABLED: "1" }).platform_email_code_disabled).toBe(
      true,
    );
    expect(loadConfig({ ...minimal, PLATFORM_EMAIL_CODE_DISABLED: "no" }).platform_email_code_disabled).toBe(
      false,
    );
  });

  it("config_dev_auth_is_case_insensitive_and_failsafe_in_prod", () => {
    expect(loadConfig({ ...minimal, DEV_AUTH: "TRUE" }).dev_auth).toBe(true);
    expect(configError({ ...prodMinimal, DEV_AUTH: "True" }).invalid).toContainEqual({
      name: "DEV_AUTH",
      reason: "must not be enabled in prod",
    });
  });

  it("config_malformed_url_escape_is_invalid_without_leaking_it", () => {
    const e = configError({ ...minimal, DATABASE_URL: "postgres://us%zzer:secretpw@h/db" });
    expect(e.invalid).toEqual([{ name: "DATABASE_URL", reason: "must be a valid URL" }]);
    expect(JSON.stringify(e.invalid) + e.message).not.toContain("secretpw");
  });

  it("config_prod_minimal_ok", () => {
    const cfg = loadConfig(prodMinimal);
    expect(cfg.app_env).toBe("prod");
    expect(cfg.platform_superuser_emails).toEqual(["root@example.com", "other@example.com"]);
    expect(cfg.github_app_id).toBe(12345);
    expect(cfg.otel_shared_token).toBeNull();
    expect(cfg.entra_tenant_id).toBeNull();
    expect(testClockEnabled(cfg)).toBe(false);
  });

  it("config_otel_token_required_by_authenticator", () => {
    expect(configError(without(prodMinimal, "OTEL_PROXY_TOKEN")).missing).toEqual(["OTEL_PROXY_TOKEN"]);
    const oidc = { ...without(prodMinimal, "OTEL_PROXY_TOKEN"), OTEL_AUTHENTICATOR: "oidc" };
    expect(() => loadConfig(oidc)).not.toThrow();
    expect(configError({ ...oidc, OTEL_AUTHENTICATOR: "shared" }).missing).toEqual(["OTEL_SHARED_TOKEN"]);
    expect(configError({ ...minimal, OTEL_AUTHENTICATOR: "nope" }).invalid.map((i) => i.name)).toEqual([
      "OTEL_AUTHENTICATOR",
    ]);
  });

  // IDN-012
  it("config_rejects_dev_auth_in_prod", () => {
    const e = configError({ ...prodMinimal, DEV_AUTH: "1" });
    expect(e.invalid).toContainEqual({ name: "DEV_AUTH", reason: "must not be enabled in prod" });
    expect(loadConfig({ ...minimal, DEV_AUTH: "true" }).dev_auth).toBe(true);
    expect(loadConfig({ ...minimal, DEV_AUTH: "yes" }).dev_auth).toBe(false);
  });

  it("config_rejects_http_base_url", () => {
    const e = configError({ ...minimal, PUBLIC_BASE_URL: "http://x" });
    expect(e.invalid.map((i) => i.name)).toContain("PUBLIC_BASE_URL");
  });

  it("config_requires_exactly_one_blob_source", () => {
    const both = configError({ ...minimal, BLOB_ACCOUNT_URL: "https://acct.blob.core.windows.net" });
    expect(both.invalid.map((i) => i.name)).toContain("BLOB_*");
    const neither = configError(without(minimal, "BLOB_CONNECTION_STRING"));
    expect(neither.invalid.map((i) => i.name)).toContain("BLOB_*");
    const account = loadConfig({
      ...without(minimal, "BLOB_CONNECTION_STRING"),
      BLOB_ACCOUNT_URL: "https://acct.blob.core.windows.net",
    });
    expect(account.blob_account_url).toBe("https://acct.blob.core.windows.net");
    expect(account.blob_connection_string).toBeNull();
  });

  it("config_reads_f2_variables", () => {
    const cfg = loadConfig({
      ...minimal,
      OAUTH_TOKEN_SIGNING_SECRET: "k".repeat(40),
      GRAPH_API_URL: "http://graph",
      ENTRA_AUTHORITY_URL: "http://authority",
      CLICKHOUSE_PG_HOST: "postgres",
      GITHUB_OAUTH_BASE_URL: "http://gh",
    });
    expect(cfg.oauth_token_signing_secret?.reveal()).toBe("k".repeat(40));
    expect(cfg.graph_api_url).toBe("http://graph");
    expect(cfg.entra_authority_url).toBe("http://authority");
    expect(cfg.clickhouse_pg_host).toBe("postgres");
    expect(cfg.github_oauth_base_url).toBe("http://gh");
  });

  // NFR-025
  it("config_rejects_shared_dict_login_in_prod", () => {
    const shared = configError({
      ...prodMinimal,
      DATABASE_URL: "postgres://gitai:pw@h/db",
      CLICKHOUSE_PG_USER: "gitai",
    });
    expect(shared.invalid).toContainEqual({
      name: "CLICKHOUSE_PG_USER",
      reason: "must be a separate read-only login",
    });
    const ok = loadConfig({
      ...prodMinimal,
      DATABASE_URL: "postgres://gitai:pw@h/db",
      CLICKHOUSE_PG_USER: "gitai_dict",
    });
    expect(ok.clickhouse_pg_user).toBe("gitai_dict");
    expect(configError(without(minimal, "CLICKHOUSE_PG_PASSWORD")).missing).toEqual([
      "CLICKHOUSE_PG_PASSWORD",
    ]);
  });

  // NFR-026
  it("config_rejects_shared_migrate_login", () => {
    const sameAsRuntime = configError({ ...minimal, MIGRATE_DATABASE_URL: "postgres://gitai_app:x@h/db" });
    expect(sameAsRuntime.invalid).toContainEqual({
      name: "MIGRATE_DATABASE_URL",
      reason: "must be a separate schema-owner login",
    });
    const sameAsDict = configError({ ...minimal, MIGRATE_DATABASE_URL: "postgres://gitai_dict:x@h/db" });
    expect(sameAsDict.invalid.map((i) => i.name)).toContain("MIGRATE_DATABASE_URL");
    const ok = loadConfig({ ...minimal, MIGRATE_DATABASE_URL: "postgres://gitai:gitai@h/db" });
    expect(ok.migrate_database_url?.reveal()).toBe("postgres://gitai:gitai@h/db");
  });

  it("config_rejects_short_signing_secret", () => {
    const e = configError({ ...minimal, OAUTH_TOKEN_SIGNING_SECRET: "short" });
    expect(e.invalid).toContainEqual({
      name: "OAUTH_TOKEN_SIGNING_SECRET",
      reason: "must be at least 32 bytes",
    });
  });

  it("config_rejects_bad_numbers_keys_and_enums", () => {
    const e = configError({
      ...minimal,
      WORKER_CONCURRENCY: "four",
      GITHUB_APP_ID: "1.5",
      SECRETS_ENCRYPTION_KEY: Buffer.alloc(16).toString("base64"),
      PLATFORM_DATA_ACCESS: "some",
      ORG_ID: "not-a-uuid",
    });
    expect(e.invalid.map((i) => i.name).sort()).toEqual(
      [
        "GITHUB_APP_ID",
        "ORG_ID",
        "PLATFORM_DATA_ACCESS",
        "SECRETS_ENCRYPTION_KEY",
        "WORKER_CONCURRENCY",
      ].sort(),
    );
    expect(e.message).toMatch(/^invalid ORG_ID: must be a UUID; /);
    expect(configError({ ...minimal, APP_ENV: "staging" }).invalid.map((i) => i.name)).toEqual(["APP_ENV"]);
  });

  it("config_empty_string_is_unset", () => {
    const cfg = loadConfig({ ...minimal, GITHUB_APP_ID: "", CLICKHOUSE_DB: "" });
    expect(cfg.github_app_id).toBeNull();
    expect(cfg.clickhouse_db).toBe("gitai");
    expect(configError({ ...minimal, DATABASE_URL: "" }).missing).toEqual(["DATABASE_URL"]);
  });

  // OTL-010: the least-privilege ClickHouse users are created only when their passwords are set
  it("clickhouse_user_passwords_are_optional_secrets (OTL-010)", () => {
    const none = loadConfig(minimal);
    expect(none.clickhouse_collector_password).toBeNull();
    expect(none.clickhouse_worker_password).toBeNull();
    expect(none.clickhouse_api_password).toBeNull();
    const cfg = loadConfig({
      ...minimal,
      CLICKHOUSE_COLLECTOR_PASSWORD: "c",
      CLICKHOUSE_WORKER_PASSWORD: "w",
      CLICKHOUSE_API_PASSWORD: "a",
    });
    expect(cfg.clickhouse_collector_password?.reveal()).toBe("c");
    expect(cfg.clickhouse_worker_password?.reveal()).toBe("w");
    expect(cfg.clickhouse_api_password?.reveal()).toBe("a");
  });

  it("clickhouse_user_passwords_prod_guard (OTL-010)", () => {
    const set = {
      CLICKHOUSE_COLLECTOR_PASSWORD: "c".repeat(24),
      CLICKHOUSE_WORKER_PASSWORD: "w".repeat(24),
      CLICKHOUSE_API_PASSWORD: "a".repeat(24),
    };
    expect(loadConfig({ ...prodMinimal, ...set }).clickhouse_api_password).not.toBeNull();
    expect(loadConfig(prodMinimal).clickhouse_worker_password).toBeNull(); // Azure: the ClickHouseInstallation owns the users
    expect(configError({ ...prodMinimal, CLICKHOUSE_API_PASSWORD: "a".repeat(24) }).invalid).toContainEqual({
      name: "CLICKHOUSE_COLLECTOR_PASSWORD",
      reason: "set all or none",
    });
    expect(
      configError({ ...prodMinimal, ...set, CLICKHOUSE_WORKER_PASSWORD: "gitai_worker" }).invalid,
    ).toContainEqual({
      name: "CLICKHOUSE_WORKER_PASSWORD",
      reason: "must not be the default or the login name",
    });
    expect(configError({ ...prodMinimal, ...set, CLICKHOUSE_API_PASSWORD: "gitai" }).invalid).toContainEqual({
      name: "CLICKHOUSE_API_PASSWORD",
      reason: "must not be the default or the login name",
    });
    // dev and test keep the defaults
    expect(
      loadConfig({ ...minimal, CLICKHOUSE_API_PASSWORD: "gitai_api" }).clickhouse_api_password,
    ).not.toBeNull();
  });

  // PRV-001 and secret hygiene
  it("config_debug_hides_secrets", () => {
    const secrets = {
      DATABASE_URL: "postgres://u:dbpassword1@h/db",
      MIGRATE_DATABASE_URL: "postgres://owner:ownerpassword2@h/db",
      CLICKHOUSE_PASSWORD: "chpassword3",
      CLICKHOUSE_PG_PASSWORD: "pgpassword4",
      CLICKHOUSE_COLLECTOR_PASSWORD: "collectorpassword16",
      CLICKHOUSE_WORKER_PASSWORD: "workerpassword17",
      CLICKHOUSE_API_PASSWORD: "apipassword18",
      BLOB_CONNECTION_STRING: "AccountKey=blobkey5;BlobEndpoint=http://x/a;",
      ENTRA_TENANT_ID: "t",
      ENTRA_CLIENT_ID: "c",
      ENTRA_CLIENT_SECRET: "entrasecret6",
      SECRETS_ENCRYPTION_KEY_PREVIOUS: Buffer.alloc(32, 9).toString("base64"),
      SMTP_URL: "smtp://u:smtppassword7@h",
      EMAIL_FROM: "a@b.c",
      OAUTH_TOKEN_SIGNING_SECRET: "signingsecret8".padEnd(40, "x"),
      GITHUB_WEBHOOK_SECRET: "whsecret9",
      GITHUB_OAUTH_CLIENT_SECRET: "ghoauthsecret10",
      GITHUB_SAML_TOKEN: "samltoken11",
      CUBE_API_SECRET: "cubesecret12",
      OTEL_PROXY_TOKEN: "proxytoken13".padEnd(40, "x"),
      OTEL_SHARED_TOKEN: "sharedtoken14",
      GITAI_SERVICE_API_KEY: "servicekey15",
    };
    const cfg = loadConfig({ ...minimal, ...secrets });
    const shown = inspect(cfg, { depth: 5 }) + JSON.stringify(cfg);
    expect(shown).toContain("***");
    for (const [name, value] of Object.entries(secrets)) {
      if (name === "ENTRA_TENANT_ID" || name === "ENTRA_CLIENT_ID" || name === "EMAIL_FROM") {
        continue;
      }
      expect(shown, name).not.toContain(value);
    }
    expect(shown).not.toContain(KEY_A);
  });
});

describe("Secret", () => {
  it("hides its value everywhere except reveal", () => {
    const s = new Secret("topsecret");
    expect(s.reveal()).toBe("topsecret");
    expect(String(s)).toBe("***");
    expect(JSON.stringify({ s })).toBe('{"s":"***"}');
    expect(inspect(s)).toBe("***");
  });
});

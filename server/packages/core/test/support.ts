import { randomBytes } from "node:crypto";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import type { DB } from "../src/db/schema.generated.js";
import { AppError } from "../src/error.js";
import { newId, type Uuid } from "../src/ids.js";
import { testEnv } from "./fixtures.js";

/** The tables T03 uses, as T04's migration creates them (T04's DDL is authoritative; 09 section 10 G53 policies). */
const DDL = `
CREATE TABLE raw_batches (id uuid PRIMARY KEY, org_id uuid NOT NULL, kind text NOT NULL, blob_key text NOT NULL,
  size_bytes int NOT NULL, principal_id uuid NULL, received_at timestamptz NOT NULL, replayed_at timestamptz NULL,
  held_for_person_id uuid NULL, held_until timestamptz NULL, updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE settings (org_id uuid NOT NULL, key text NOT NULL, value jsonb NOT NULL, updated_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(), PRIMARY KEY (org_id, key));
CREATE TABLE audit_log (id uuid PRIMARY KEY, org_id uuid NULL, actor_person_id uuid NULL, action text NOT NULL,
  target text NOT NULL, details jsonb NOT NULL DEFAULT '{}', at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now());
CREATE TABLE deployment_settings (key text PRIMARY KEY, value jsonb NOT NULL, locked bool NOT NULL DEFAULT false,
  updated_at timestamptz NOT NULL DEFAULT now());
ALTER TABLE raw_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
CREATE POLICY org_isolation ON raw_batches USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all');
CREATE POLICY org_isolation ON settings USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all');
CREATE POLICY org_isolation ON audit_log USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all');
`;

function poolFor(url: string, schema: string | null, max: number): pg.Pool {
  return new pg.Pool({
    connectionString: url,
    max,
    ...(schema === null ? {} : { options: `-c search_path=${schema}` }),
  });
}

function kyselyOver(pool: pg.Pool): Kysely<DB> {
  return new Kysely<DB>({ dialect: new PostgresDialect({ pool }) });
}

function required(name: string): string {
  const v = testEnv()[name];
  if (v === undefined) {
    throw AppError.internal(`${name} is not set`);
  }
  return v;
}

export const ownerUrl = (): string => required("MIGRATE_DATABASE_URL");
export const runtimeUrl = (): string => required("DATABASE_URL");

/** Creates the runtime login if it is missing (T04's `migrate` may not have run); safe to call from parallel files. */
export async function ensureRuntimeLogin(owner: pg.Pool): Promise<void> {
  const u = new URL(runtimeUrl());
  const name = decodeURIComponent(u.username);
  const password = decodeURIComponent(u.password);
  const client = await owner.connect();
  try {
    await client.query("BEGIN");
    await client.query("SELECT pg_advisory_xact_lock(8472001)");
    const existing = await client.query("SELECT 1 FROM pg_roles WHERE rolname = $1", [name]);
    if (existing.rowCount === 0) {
      await client.query(
        `CREATE ROLE ${name} LOGIN PASSWORD '${password.replaceAll("'", "''")}' NOSUPERUSER NOCREATEROLE NOCREATEDB`,
      );
    }
    await client.query("COMMIT");
  } catch (e) {
    await client.query("ROLLBACK");
    throw e;
  } finally {
    client.release();
  }
}

export interface TestSchema {
  schema: string;
  /** The runtime login's query builder, so a `TestSchema` can be passed to `withOrg` like `Stores`. */
  pg: Kysely<DB>;
  /** The schema owner (bypasses row-level security): setup and assertions. */
  ownerPool: pg.Pool;
  ownerDb: Kysely<DB>;
  /** The runtime login `gitai_app` (row-level security applies). */
  appPool: pg.Pool;
  appDb: Kysely<DB>;
  drop(): Promise<void>;
}

/** A throwaway schema `t_<random>` with the T03 tables, one pool per login, both with that `search_path` (09 section 8.1). */
export async function createTestSchema(opts: { appPoolMax?: number } = {}): Promise<TestSchema> {
  const schema = `t_${randomBytes(6).toString("hex")}`;
  const plain = poolFor(ownerUrl(), null, 1);
  await ensureRuntimeLogin(plain);
  await plain.query(`CREATE SCHEMA ${schema}`);
  await plain.end();

  const ownerPool = poolFor(ownerUrl(), schema, 4);
  await ownerPool.query(DDL);
  const login = decodeURIComponent(new URL(runtimeUrl()).username);
  await ownerPool.query(`GRANT USAGE ON SCHEMA ${schema} TO ${login}`);
  await ownerPool.query(`GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA ${schema} TO ${login}`);
  const appPool = poolFor(runtimeUrl(), schema, opts.appPoolMax ?? 4);
  const ownerDb = kyselyOver(ownerPool);
  const appDb = kyselyOver(appPool);
  return {
    schema,
    pg: appDb,
    ownerPool,
    ownerDb,
    appPool,
    appDb,
    async drop() {
      await appDb.destroy();
      await ownerPool.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
      await ownerDb.destroy();
    },
  };
}

/** A fresh org id for one test file; files run in parallel and never share orgs. */
export function newOrg(): Uuid {
  return newId();
}

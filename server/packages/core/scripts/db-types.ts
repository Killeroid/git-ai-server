// Regenerates src/db/schema.generated.ts (09 section 10 TS3). Behind `task db:types`; needs the stores running.
//
// Applies the Postgres migrations (T04's runner, `migrate.runPostgres`) to a scratch database, runs kysely-codegen
// on it and drops it.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { Kysely, PostgresDialect } from "kysely";
import pg from "pg";
import type { DB } from "../src/db/schema.generated.js";
import { AppError } from "../src/error.js";
import { runPostgres } from "../src/migrate.js";

const packageDir = resolve(import.meta.dirname, "..");
const outFile = join(packageDir, "src/db/schema.generated.ts");

function withDatabase(url: string, database: string): string {
  const u = new URL(url);
  u.pathname = `/${database}`;
  return u.toString();
}

function runCodegen(url: string): Promise<void> {
  return new Promise((done, fail) => {
    const child = spawn(
      "pnpm",
      [
        "exec",
        "kysely-codegen",
        "--dialect",
        "postgres",
        "--url",
        "env(GITAI_TYPES_URL)",
        "--out-file",
        outFile,
        "--exclude-pattern",
        "public._migrations",
      ],
      { cwd: packageDir, env: { ...process.env, GITAI_TYPES_URL: url }, stdio: "inherit" },
    );
    child.on("error", fail);
    child.on("exit", (code) => {
      if (code === 0) {
        done();
      } else {
        fail(AppError.internal(`kysely-codegen exited with ${String(code)}`));
      }
    });
  });
}

async function main(): Promise<void> {
  const adminUrl = process.env.MIGRATE_DATABASE_URL ?? "postgres://gitai:gitai@localhost:5432/gitai";
  const scratch = `gitai_types_${randomBytes(4).toString("hex")}`;
  const admin = new pg.Client({ connectionString: adminUrl });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${scratch}`);
  try {
    const scratchUrl = withDatabase(adminUrl, scratch);
    const db = new Kysely<DB>({
      dialect: new PostgresDialect({ pool: new pg.Pool({ connectionString: scratchUrl }) }),
    });
    try {
      await runPostgres(db);
    } finally {
      await db.destroy();
    }
    await runCodegen(scratchUrl);
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${scratch} WITH (FORCE)`);
    await admin.end();
  }
}

await main();

// T08 integration tests: the `gitai-api` command as a child process (exit codes and messages). Implements PLT-013
// (partly) and IDN-012 (partly). The child never listens: every case fails or finishes before `serve` binds a port.
import { spawn } from "node:child_process";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { createScratch, readEnvTest, testEnv } from "./support.js";

const API_DIR = resolve(import.meta.dirname, "..");

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** `src/main.ts <args>` under tsx with exactly `env` (nothing inherited but PATH). */
function runMain(args: string[], env: Record<string, string>): Promise<Run> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts", ...args], {
      cwd: API_DIR,
      env: { PATH: process.env.PATH ?? "", ...env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 90_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
  });
}

function defined(env: Record<string, string | undefined>): Record<string, string> {
  return Object.fromEntries(Object.entries(env).flatMap(([k, v]) => (v === undefined ? [] : [[k, v]])));
}

describe("gitai-api command", () => {
  it("serve_without_database_url_exits_1 (PLT-013)", async () => {
    const run = await runMain(["serve"], defined(testEnv({ DATABASE_URL: undefined })));
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("DATABASE_URL");
  }, 120_000);

  it("default_command_is_serve (PLT-013)", async () => {
    const run = await runMain([], defined(testEnv({ DATABASE_URL: undefined })));
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("DATABASE_URL");
  }, 120_000);

  it("serve_refuses_dev_auth_in_prod (IDN-012)", async () => {
    // .env.test is a complete environment (fake values), so DEV_AUTH is the one thing wrong
    const base = await readEnvTest();
    const run = await runMain(
      ["serve"],
      defined({
        ...base,
        APP_ENV: "prod",
        DEV_AUTH: "1",
        PUBLIC_BASE_URL: "https://gitai.example.com",
        SECRETS_ENCRYPTION_KEY_PREVIOUS: undefined,
      }),
    );
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("DEV_AUTH");
  }, 120_000);

  it("reencrypt_secrets_runs (PLT-013)", async () => {
    // a scratch database: the shared one may hold secrets sealed with other keys
    const scratch = await createScratch();
    try {
      const mig = await runMain(["migrate"], scratch.env);
      expect(mig.code, mig.stderr).toBe(0);
      const run = await runMain(["reencrypt-secrets"], scratch.env);
      expect(run.code, run.stderr).toBe(0);
      expect(run.stdout).toContain("reencrypted 0 secret(s)");
      expect(run.stderr).not.toContain("not implemented");
    } finally {
      await scratch.drop();
    }
  }, 180_000);

  it("reencrypt_secrets_needs_a_database (PLT-013)", async () => {
    const run = await runMain(["reencrypt-secrets"], defined(testEnv({ DATABASE_URL: undefined })));
    expect(run.code).toBe(1);
    expect(run.stderr).toContain("DATABASE_URL");
  }, 120_000);

  it("migrate_exit_codes_and_rerun (PLT-013)", async () => {
    const missing = await runMain(["migrate"], defined(testEnv({ DATABASE_URL: undefined })));
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("DATABASE_URL");

    // a scratch database, so a run never touches the stores' shared database (twice: it is idempotent)
    const scratch = await createScratch();
    try {
      for (let run = 1; run <= 2; run++) {
        const ok = await runMain(["migrate"], scratch.env);
        expect(ok.code, `run ${String(run)}: ${ok.stderr}`).toBe(0);
      }
      const tables = await scratch.owner.query<{ n: string }>(
        "SELECT count(*) AS n FROM information_schema.tables WHERE table_schema = 'public' AND table_type = 'BASE TABLE'",
      );
      expect(Number(tables.rows[0]?.n)).toBeGreaterThanOrEqual(60); // 59 base tables and _migrations, plus later add-only ones
    } finally {
      await scratch.drop();
    }
  }, 180_000);
});

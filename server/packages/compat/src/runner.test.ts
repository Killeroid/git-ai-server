import { existsSync } from "node:fs";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CompatError } from "./errors.js";
import { GitAiRunner, type RunSpec } from "./runner.js";

// REC-007: the pinned git-ai binary runs as a subprocess. Binary-dependent cases need GITAI_BIN (CI sets it,
// 09 section 10.8 TS14); without it they are reported as skipped.
const gitaiBin = process.env.GITAI_BIN;
const haveBin = gitaiBin !== undefined && existsSync(gitaiBin);
if (!haveBin) {
  process.stderr.write(
    "runner.test.ts: GITAI_BIN is not set to an existing file; runner_version and runner_timeout are skipped\n",
  );
}

let dir = "";

beforeAll(async () => {
  dir = await mkdtemp(join(tmpdir(), "gitai-runner-"));
});

afterAll(async () => {
  await rm(dir, { recursive: true, force: true });
});

async function script(name: string, body: string): Promise<string> {
  const path = join(dir, name);
  await writeFile(path, `#!/bin/sh\n${body}\n`);
  await chmod(path, 0o755);
  return path;
}

function spec(args: string[], extra: Partial<RunSpec> = {}): RunSpec {
  return { cwd: dir, home: dir, env: [], args, timeout_ms: 10_000, ...extra };
}

describe("GitAiRunner", () => {
  it.skipIf(!haveBin)("runner_version", async () => {
    const version = await new GitAiRunner({ bin: gitaiBin ?? "" }).version();
    expect(version.startsWith("1.7.7")).toBe(true);
  });

  it.skipIf(!haveBin)("runner_timeout", async () => {
    const home = await mkdtemp(join(dir, "home-"));
    const started = performance.now();
    const out = await new GitAiRunner({ bin: gitaiBin ?? "" }).run(
      spec(["bg", "run"], { cwd: home, home, timeout_ms: 500 }),
    );
    expect(out.timed_out).toBe(true);
    expect(out.status).toBe(-1);
    expect(performance.now() - started).toBeLessThan(2000);
  });

  it("runner_env_cleared", async () => {
    const bin = await script("print-env.sh", "env");
    const previous = process.env.SECRET_X;
    process.env.SECRET_X = "1";
    try {
      const home = join(dir, "home with space");
      const out = await new GitAiRunner({ bin }).run(spec([], { home, env: [["EXTRA_X", "yes"]] }));
      const lines = out.stdout.split("\n");
      expect(out.status).toBe(0);
      expect(lines.some((line) => line.startsWith("SECRET_X="))).toBe(false);
      expect(lines).toContain(`HOME=${home}`);
      expect(lines).toContain("GIT_TERMINAL_PROMPT=0");
      expect(lines).toContain("LANG=C.UTF-8");
      expect(lines).toContain("EXTRA_X=yes");
    } finally {
      if (previous === undefined) {
        delete process.env.SECRET_X;
      } else {
        process.env.SECRET_X = previous;
      }
    }
  });

  it("runner_truncates_and_reports_exit_code", async () => {
    const noisy = await script("noisy.sh", "head -c 2097152 /dev/zero | tr '\\000' a\nexit 3");
    const out = await new GitAiRunner({ bin: noisy }).run(spec([]));
    expect(out.status).toBe(3);
    expect(out.timed_out).toBe(false);
    expect(out.stdout.endsWith("…[truncated]")).toBe(true);
    expect(out.stdout.length).toBe(1024 * 1024 + "…[truncated]".length);
    const killed = await script("killed.sh", "kill -9 $$");
    const signalled = await new GitAiRunner({ bin: killed }).run(spec([]));
    expect(signalled.status).toBe(-1);
    expect(signalled.timed_out).toBe(false);
  });

  // Review note T06-R3: spawn's synchronous throw for a NUL byte becomes CompatError("Io").
  it("runner_invalid_arguments_are_io_errors", async () => {
    const bin = await script("ok.sh", "exit 0");
    const runner = new GitAiRunner({ bin });
    await expect(runner.run(spec(["a\0b"]))).rejects.toMatchObject({ name: "CompatError", code: "Io" });
    await expect(runner.run(spec([], { env: [["A\0B", "x"]] }))).rejects.toMatchObject({
      name: "CompatError",
      code: "Io",
    });
  });

  it("runner_spawn_failure_is_io_error", async () => {
    const run = new GitAiRunner({ bin: join(dir, "does-not-exist") }).run(spec([]));
    await expect(run).rejects.toBeInstanceOf(CompatError);
    await expect(run).rejects.toMatchObject({ code: "Io" });
  });
});

// Owned by T33. The reconciliation sandbox (REC-008, NFR-017): a throwaway clone of the mirror whose only remote is
// `origin` with the repo's canonical URL (no token), an isolated `HOME` with the git-ai config, and nothing else.
// Network, CPU and memory limits come from the worker pod (T42).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, lstat, mkdir, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { setTimeout as sleep } from "node:timers/promises";
import { join, resolve } from "node:path";
import type { RunSpec } from "@gitai/compat";
import { AppError, type Stores } from "@gitai/core";
import { gitIn, type Mirror } from "@gitai/gitops";
import { z } from "zod";
import type { JobCtx } from "../jobs/types.js";

/** What the sandbox needs from a job context (a `JobCtx` is one). */
export type SandboxCtx = Pick<JobCtx, "job" | "mirrors_root" | "log"> & { stores: Pick<Stores, "config"> };

const GIT_TIMEOUT_MS = 120_000;
const FETCH_TIMEOUT_MS = 900_000;

export class Sandbox {
  private constructor(
    readonly root: string,
    readonly home: string,
    readonly repo: string,
    private readonly key: string,
    private readonly ctx: SandboxCtx,
  ) {}

  /**
   * `{MIRROR_ROOT}/../sandboxes/{job_id}` with `home/` and `repo/` (a leftover of an earlier run is removed first).
   * `origin_url` is `repos.url_normalized`: git-ai reports it as the repo URL. The CLI's own fetches from `origin` are
   * pointed at the mirror by an `insteadOf` rule in the sandbox `HOME` (the remote config keeps the canonical URL), so
   * they need no token and read the commits `ensureFresh` fetched; nothing is ever pushed (`--skip-push`).
   */
  static async create(ctx: SandboxCtx, mirror: Mirror, origin_url: string): Promise<Sandbox> {
    const key = ctx.stores.config.gitai_service_api_key?.reveal();
    if (key === undefined || key === "") {
      throw AppError.internal(
        "GITAI_SERVICE_API_KEY is not set: the reconciliation sandbox cannot upload notes",
      );
    }
    const sandboxes = resolve(ctx.mirrors_root, "..", "sandboxes");
    // only the worker's user may enter: a sandbox HOME holds a running daemon with the service key in its env
    await mkdir(sandboxes, { recursive: true, mode: 0o700 });
    await chmod(sandboxes, 0o700);
    await sweepStale(ctx, sandboxes);
    const root = join(sandboxes, ctx.job.id);
    const home = join(root, "home");
    const repo = join(root, "repo");
    await stopDaemons(ctx, home);
    await rm(root, { recursive: true, force: true });
    await mkdir(home, { recursive: true });
    await mkdir(repo, { recursive: true });
    try {
      await mirror.worktreeClone(repo, origin_url);
      await gitIn(repo, ["config", "user.name", "git-ai-teams"], GIT_TIMEOUT_MS);
      await gitIn(repo, ["config", "user.email", "reconcile@gitai.invalid"], GIT_TIMEOUT_MS);
      await gitIn(
        root,
        ["config", "--file", join(home, ".gitconfig"), `url.${mirror.path}.insteadOf`, origin_url],
        GIT_TIMEOUT_MS,
      );
      await mkdir(join(home, ".git-ai"), { recursive: true });
      const config = {
        api_base_url: ctx.stores.config.public_base_url,
        notes_backend: { kind: "http" },
        disable_auto_updates: true,
        disable_version_checks: true,
      };
      await writeFile(join(home, ".git-ai", "config.json"), JSON.stringify(config));
    } catch (error) {
      await rm(root, { recursive: true, force: true });
      throw error;
    }
    return new Sandbox(root, home, repo, key, ctx);
  }

  /** The git-ai run in the clone: `GitAiRunner` adds `PATH`, `HOME`, `GIT_TERMINAL_PROMPT`, `LANG`, `SSL_CERT_FILE`. */
  spec(args: string[], timeout_ms: number): RunSpec {
    return { cwd: this.repo, home: this.home, env: [["GIT_AI_API_KEY", this.key]], args, timeout_ms };
  }

  /**
   * Fetches the PR head and the base branch from the mirror path (never from `origin`), then returns the SHAs of
   * `need` the clone does not have. When nothing is missing, `checkout` is checked out detached.
   */
  async prepare(
    mirror: Mirror,
    pr_number: number,
    base_ref: string,
    need: string[],
    checkout: string,
  ): Promise<string[]> {
    const n = String(pr_number);
    for (const refspec of [
      `+refs/pull/${n}/head:refs/remotes/origin/pull/${n}/head`,
      `+refs/heads/${base_ref}:refs/remotes/origin/${base_ref}`,
    ]) {
      // a ref the mirror lacks is not fatal: what counts is whether the commits below are present
      await gitIn(
        this.repo,
        ["fetch", "--quiet", "--no-tags", "--", mirror.path, refspec],
        FETCH_TIMEOUT_MS,
      ).catch((error: unknown) => {
        this.ctx.log.warn(
          { refspec, reason: error instanceof Error ? error.message : String(error) },
          "sandbox fetch from the mirror failed",
        );
      });
    }
    const missing: string[] = [];
    for (const sha of need) {
      const found = await gitIn(this.repo, ["cat-file", "-e", `${sha}^{commit}`], GIT_TIMEOUT_MS).then(
        () => true,
        () => false,
      );
      if (!found) {
        missing.push(sha);
      }
    }
    if (missing.length === 0) {
      await gitIn(this.repo, ["checkout", "--quiet", "--detach", checkout], GIT_TIMEOUT_MS);
    }
    return missing;
  }

  /**
   * Kills any process still running with this sandbox's `HOME` (a daemon that `git-ai daemon shutdown` did not stop
   * carries the service key in its environment), then removes the sandbox and the daemon's socket directory. With
   * `failed` under `APP_ENV=test` the sandbox files are kept for debugging and the path logged; processes never are.
   */
  async cleanup(failed: boolean): Promise<void> {
    await stopDaemons(this.ctx, this.home);
    if (failed && this.ctx.stores.config.app_env === "test") {
      this.ctx.log.warn({ sandbox: this.root }, "reconcile sandbox kept after a failed job (APP_ENV=test)");
      return;
    }
    try {
      await removeSandbox(this.root);
    } catch (error) {
      // a leftover directory is swept later; it must never replace the job's own outcome
      this.ctx.log.warn({ sandbox: this.root, reason: message(error) }, "reconcile sandbox not removed");
    }
  }
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Sandbox directories are named by job id (UUID v7); anything else under `sandboxes/` is never touched. */
const JOB_DIR = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const SWEEP_AGE_MS = 3_600_000;
let lastSweep: number | null = null;

/** Wall-clock time: sandbox ages are about real files, never the test clock (which e2e tests move by days). */
function wallNow(): number {
  return performance.timeOrigin + performance.now();
}

async function removeSandbox(root: string): Promise<void> {
  // the stopped daemon may still be writing its last files: retry ENOTEMPTY and EBUSY for a while
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
  await rm(daemonSocketDir(join(root, "home")), { recursive: true, force: true });
}

/**
 * Where the pinned daemon puts its lock, pid file and sockets when the path under `HOME` is too long for a Unix socket
 * (upstream `src/daemon.rs` `DaemonConfig::from_internal_dir`, line 362: `<temp dir>/git-ai-d-<first 16 hex of
 * sha256(internal dir)>`; the sandbox gives the CLI no `TMPDIR`, so the temp dir is `/tmp`). Only used to delete it.
 */
export function daemonSocketDir(home: string): string {
  const internal = join(home, ".git-ai", "internal");
  return join("/tmp", `git-ai-d-${createHash("sha256").update(internal).digest("hex").slice(0, 16)}`);
}

/** Process ids whose environment holds `HOME=<home>` (`/proc`, Linux workers), else those of the daemon pid files. */
export async function processesWithHome(home: string): Promise<number[]> {
  const marker = `HOME=${home}`;
  if (existsSync("/proc/self/environ")) {
    const pids: number[] = [];
    for (const entry of await readdir("/proc")) {
      if (!/^\d+$/.test(entry) || Number(entry) === process.pid) {
        continue;
      }
      const environ = await readFile(join("/proc", entry, "environ")).catch(() => null);
      if (environ?.toString("utf8").split("\0").includes(marker) === true) {
        pids.push(Number(entry));
      }
    }
    return pids;
  }
  // Without /proc (developer machines; macOS hides other processes' environments): the daemon's own pid file, and only
  // when that pid is alive and started when the file says (within 5 s), so a reused pid is never signalled.
  const pids: number[] = [];
  for (const dir of [join(home, ".git-ai", "internal", "daemon"), daemonSocketDir(home)]) {
    const meta = await readFile(join(dir, "daemon.pid.json"), "utf8").catch(() => null);
    const parsed = meta === null ? null : pidMeta.safeParse(safeJson(meta));
    if (parsed?.success !== true || parsed.data.pid === process.pid) {
      continue;
    }
    const started = await processStartMs(parsed.data.pid);
    if (started !== null && Math.abs(started - parsed.data.started_at_ns / 1e6) <= 5_000) {
      pids.push(parsed.data.pid);
    }
  }
  return pids;
}

/** Start time of `pid` (`ps -o lstart=`, second resolution), or null when it is not running. */
async function processStartMs(pid: number): Promise<number | null> {
  const out = await new Promise<string>((done) => {
    execFile("ps", ["-o", "lstart=", "-p", String(pid)], { timeout: 10_000 }, (_e, stdout) => {
      done(typeof stdout === "string" ? stdout.trim() : "");
    });
  });
  const at = out === "" ? Number.NaN : new Date(out).getTime();
  return Number.isFinite(at) ? at : null;
}

/** Upstream `DaemonPidMeta` (`src/daemon.rs` `write_pid_metadata`): `{ "pid": <u32>, "started_at_ns": <u128> }`. */
const pidMeta = z.object({ pid: z.number().int().positive(), started_at_ns: z.number().nonnegative() });

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

function signal(pid: number, sig: NodeJS.Signals): void {
  try {
    process.kill(pid, sig);
  } catch {
    // already gone
  }
}

/**
 * Stops every process running with `home` as its `HOME`: SIGTERM, up to 2 s of grace, then SIGKILL for the rest.
 * Logs how many it found (none after a clean shutdown).
 */
export async function stopDaemons(ctx: Pick<SandboxCtx, "log">, home: string): Promise<number> {
  const pids = await processesWithHome(home);
  if (pids.length === 0) {
    return 0;
  }
  for (const pid of pids) {
    signal(pid, "SIGTERM");
  }
  for (let i = 0; i < 20 && pids.some(alive); i++) {
    await sleep(100);
  }
  const killed = pids.filter(alive);
  for (const pid of killed) {
    signal(pid, "SIGKILL");
  }
  ctx.log.warn(
    { processes: pids.length, killed: killed.length },
    "stopped processes left in a reconcile sandbox",
  );
  return pids.length;
}

/**
 * At most once an hour per process (the first time at the first sandbox after startup): sandboxes older than an hour
 * are left over from a crashed worker or a killed job (a job ends within 30 minutes). Their processes are stopped and
 * their files and daemon socket directories removed. Only directories named like a job id are touched (never a
 * symlink or another entry such as `lost+found`), and nothing here can fail `Sandbox.create`: errors are logged.
 */
async function sweepStale(ctx: Pick<SandboxCtx, "log">, sandboxes: string): Promise<void> {
  const now = wallNow();
  if (lastSweep !== null && now - lastSweep < SWEEP_AGE_MS) {
    return;
  }
  lastSweep = now;
  try {
    let removed = 0;
    for (const entry of await readdir(sandboxes)) {
      if (!JOB_DIR.test(entry)) {
        continue;
      }
      const root = join(sandboxes, entry);
      try {
        const info = await lstat(root);
        if (!info.isDirectory() || now - info.mtimeMs < SWEEP_AGE_MS) {
          continue;
        }
        await stopDaemons(ctx, join(root, "home"));
        await removeSandbox(root);
        removed += 1;
      } catch (error) {
        ctx.log.warn({ sandbox: root, reason: message(error) }, "stale reconcile sandbox not swept");
      }
    }
    if (removed > 0) {
      ctx.log.warn({ removed }, "removed stale reconcile sandboxes");
    }
  } catch (error) {
    ctx.log.warn({ reason: message(error) }, "reconcile sandbox sweep failed");
  }
}

/** Tests only: makes the next `Sandbox.create` sweep again. */
export function resetSweep(): void {
  lastSweep = null;
}

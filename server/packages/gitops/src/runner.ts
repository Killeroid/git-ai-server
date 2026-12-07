import { spawn } from "node:child_process";
import { mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pino } from "pino";
import { GitError, redact } from "./errors.js";

/** Output limit for every call (T07 task file, TypeScript notes item 3); overflow is `GitError` `io`. */
export const MAX_BUFFER = 256 * 1024 * 1024;
export const DEFAULT_TIMEOUT_MS = 120_000;
export const FETCH_TIMEOUT_MS = 900_000;
export const BLAME_TIMEOUT_MS = 300_000;

/** Optional extras of one call (T07F1): extra environment (credentials travel here, never in argv) and an abort signal. */
export interface RunOptions {
  env?: Record<string, string>;
  signal?: AbortSignal;
}

export interface RunResult {
  status: number;
  stdout: Buffer;
  stderr: string;
}

// Package-local logger, used only for the redacted debug command log (task notes item 4).
const log = pino({ name: "gitops", level: process.env.LOG_LEVEL ?? "info" });

const PASS_THROUGH = [
  "SSL_CERT_FILE",
  "GIT_SSL_CAINFO",
  "HTTPS_PROXY",
  "HTTP_PROXY",
  "NO_PROXY",
  "https_proxy",
  "http_proxy",
  "no_proxy",
];
const GIT_FLAGS = [
  "-c",
  "core.quotepath=off",
  "-c",
  "color.ui=never",
  "-c",
  "core.pager=cat",
  "-c",
  "credential.helper=",
];

let privateHome: string | undefined;

/** A private, empty HOME so no user git config is read (created once per process). */
function home(): string {
  if (privateHome === undefined) {
    const dir = join(tmpdir(), `gitai-gitops-home-${String(process.pid)}`);
    mkdirSync(dir, { recursive: true });
    privateHome = dir;
  }
  return privateHome;
}

/** Built from scratch, never from `process.env` wholesale. Proxy variables pass through (09 section 10 G38). */
function gitEnv(): Record<string, string> {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/local/bin:/usr/bin:/bin",
    HOME: home(),
    GIT_TERMINAL_PROMPT: "0",
    GIT_CONFIG_NOSYSTEM: "1",
    LANG: "C.UTF-8",
  };
  for (const name of PASS_THROUGH) {
    const value = process.env[name];
    if (value !== undefined) env[name] = value;
  }
  return env;
}

/** SIGKILLs the process group of a git child, so helpers it spawned die with it. Already gone is fine. */
function killGroup(pid: number | undefined): void {
  if (pid === undefined) return;
  try {
    process.kill(-pid, "SIGKILL");
  } catch {
    // ESRCH: the group is already gone
  }
}

/**
 * Runs `git <args>` in `dir` and returns the exit status. Only a timeout, a spawn failure, an output
 * overflow or a signal reject; a non-zero exit is a normal result (callers such as `isAncestor` read it).
 */
export function runStatus(
  dir: string,
  args: string[],
  timeout_ms: number,
  max_buffer = MAX_BUFFER,
  opts: RunOptions = {},
): Promise<RunResult> {
  const started = performance.now();
  return new Promise((resolve, reject) => {
    const fail = (error: GitError): void => {
      log.debug(
        { args: args.map(redact), cwd: dir, duration_ms: performance.now() - started, code: error.code },
        "git failed",
      );
      reject(error);
    };
    if (opts.signal?.aborted === true) {
      fail(GitError.timeout(args)); // already aborted: nothing is started
      return;
    }
    try {
      // `spawn`, not `execFile`: execFile has no `detached`. git runs helpers (git-remote-http) that outlive a SIGKILL
      // of git itself (seen on Linux), so git gets its own process group and the whole group is killed on a stop.
      const child = spawn("git", [...GIT_FLAGS, ...args], {
        cwd: dir,
        detached: true,
        env: { ...gitEnv(), ...opts.env },
        stdio: ["ignore", "pipe", "pipe"],
      });
      const out: Buffer[] = [];
      const err: Buffer[] = [];
      let out_size = 0;
      let err_size = 0;
      let stopped: "timeout" | "abort" | "overflow" | undefined;
      const stop = (why: "timeout" | "abort" | "overflow"): void => {
        if (stopped !== undefined) return;
        stopped = why;
        killGroup(child.pid);
      };
      const timer = setTimeout(() => {
        stop("timeout");
      }, timeout_ms);
      const onAbort = (): void => {
        stop("abort");
      };
      opts.signal?.addEventListener("abort", onAbort, { once: true });
      const finish = (): void => {
        clearTimeout(timer);
        opts.signal?.removeEventListener("abort", onAbort);
      };
      child.stdout.on("data", (b: Buffer) => {
        out_size += b.length;
        if (out_size > max_buffer) stop("overflow");
        else out.push(b);
      });
      child.stderr.on("data", (b: Buffer) => {
        err_size += b.length;
        if (err_size > max_buffer) stop("overflow");
        else err.push(b);
      });
      let settled = false;
      child.on("error", (e) => {
        if (settled) return;
        settled = true;
        finish();
        fail(GitError.io(e.message, args));
      });
      child.on("close", (code) => {
        if (settled) return;
        settled = true;
        finish();
        const stdout = Buffer.concat(out);
        const text = Buffer.concat(err).toString("utf8");
        if (stopped === "overflow") {
          fail(GitError.io(`output of git exceeded the limit of ${String(max_buffer)} bytes`, args));
        } else if (stopped !== undefined) {
          fail(GitError.timeout(args)); // timed out, or aborted by the caller: the child was killed
        } else if (code === 0) {
          log.debug({ args: args.map(redact), cwd: dir, duration_ms: performance.now() - started }, "git ok");
          resolve({ status: 0, stdout, stderr: text });
        } else if (code !== null) {
          log.debug(
            { args: args.map(redact), cwd: dir, duration_ms: performance.now() - started, status: code },
            "git exited",
          );
          resolve({ status: code, stdout, stderr: text });
        } else {
          fail(GitError.command(args, null, text)); // killed by a signal that was not ours
        }
      });
    } catch (e) {
      fail(GitError.io(e instanceof Error ? e.message : String(e), args));
    }
  });
}

/** Like `runStatus`, but a non-zero exit throws `GitError` `command` with the redacted stderr. */
export async function run(
  dir: string,
  args: string[],
  timeout_ms = DEFAULT_TIMEOUT_MS,
  max_buffer = MAX_BUFFER,
  opts: RunOptions = {},
): Promise<Buffer> {
  const result = await runStatus(dir, args, timeout_ms, max_buffer, opts);
  if (result.status !== 0) throw GitError.command(args, result.status, result.stderr);
  return result.stdout;
}

/** Escape hatch (09 section 10 D7): runs git in any directory and returns UTF-8 stdout. */
export async function gitIn(dir: string, args: string[], timeout_ms: number): Promise<string> {
  return (await run(dir, args, timeout_ms)).toString("utf8");
}

/** Rejects revisions that start with `-` or contain whitespace before they reach git (task file step 17). */
export function checkRev(rev: string, what = "revision"): void {
  if (rev === "" || rev.startsWith("-") || /\s/.test(rev))
    throw GitError.parse(`invalid ${what} ${JSON.stringify(redact(rev))}`);
}

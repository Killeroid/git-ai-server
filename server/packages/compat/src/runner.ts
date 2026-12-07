import { spawn, type ChildProcessByStdio } from "node:child_process";
import { tmpdir } from "node:os";
import type { Readable } from "node:stream";
import { CompatError } from "./errors.js";

export interface RunSpec {
  cwd: string;
  home: string;
  env: [string, string][];
  args: string[];
  timeout_ms: number;
}
export interface RunOutput {
  status: number;
  stdout: string;
  stderr: string;
  timed_out: boolean;
}

const MAX_OUTPUT_BYTES = 1024 * 1024;
const TRUNCATED = "…[truncated]";
const VERSION_TIMEOUT_MS = 10_000;

/** Keeps the first MiB of a stream and remembers whether anything was dropped. */
class Capture {
  readonly #chunks: Buffer[] = [];
  #size = 0;
  #dropped = false;

  push(chunk: Buffer): void {
    const room = MAX_OUTPUT_BYTES - this.#size;
    if (chunk.length > room) {
      this.#dropped = true;
    }
    if (room > 0) {
      const kept = chunk.subarray(0, room);
      this.#chunks.push(kept);
      this.#size += kept.length;
    }
  }

  text(): string {
    const text = Buffer.concat(this.#chunks).toString("utf8");
    return this.#dropped ? text + TRUNCATED : text;
  }
}

/** Runs the pinned git-ai binary as a subprocess (REC-007). Never queues: callers bound concurrency. */
export class GitAiRunner {
  readonly #bin: string;

  constructor(opts: { bin: string }) {
    this.#bin = opts.bin;
  }

  /** Runs with an environment built from scratch (never the server's): `PATH`, `HOME=spec.home`,
   * `GIT_TERMINAL_PROMPT=0`, `LANG=C.UTF-8`, `SSL_CERT_FILE` if set, then `spec.env`. On timeout the direct
   * child is killed with SIGKILL and the result has `timed_out: true` and `status: -1`. */
  run(spec: RunSpec): Promise<RunOutput> {
    const env: Record<string, string> = {};
    const { PATH: path, SSL_CERT_FILE: certFile } = process.env;
    if (path !== undefined) {
      env.PATH = path;
    }
    env.HOME = spec.home;
    env.GIT_TERMINAL_PROMPT = "0";
    env.LANG = "C.UTF-8";
    if (certFile !== undefined) {
      env.SSL_CERT_FILE = certFile;
    }
    for (const [name, value] of spec.env) {
      env[name] = value;
    }

    let child: ChildProcessByStdio<null, Readable, Readable>;
    try {
      child = spawn(this.#bin, spec.args, { cwd: spec.cwd, env, stdio: ["ignore", "pipe", "pipe"] });
    } catch (err) {
      // spawn throws synchronously for invalid arguments (a NUL byte in an argument or env entry).
      const detail = err instanceof Error ? err.message : String(err);
      return Promise.reject(new CompatError("Io", `could not run ${this.#bin}: ${detail}`, { cause: err }));
    }
    return new Promise((resolve, reject) => {
      const stdout = new Capture();
      const stderr = new Capture();
      let settled = false;
      const settle = (output: RunOutput | CompatError): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (output instanceof CompatError) {
          reject(output);
        } else {
          resolve(output);
        }
      };
      // Resolve on expiry rather than on "close": a grandchild may keep the pipes open after the kill.
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        child.stdout.destroy();
        child.stderr.destroy();
        settle({ status: -1, stdout: stdout.text(), stderr: stderr.text(), timed_out: true });
      }, spec.timeout_ms);
      child.stdout.on("data", (chunk: Buffer) => {
        stdout.push(chunk);
      });
      child.stderr.on("data", (chunk: Buffer) => {
        stderr.push(chunk);
      });
      child.on("error", (err) => {
        settle(new CompatError("Io", `could not run ${this.#bin}: ${err.message}`, { cause: err }));
      });
      child.on("close", (code) => {
        settle({ status: code ?? -1, stdout: stdout.text(), stderr: stderr.text(), timed_out: false });
      });
    });
  }

  /** `git-ai --version` (trimmed stdout); rejects with `CompatError("Io")` on a non-zero status. */
  async version(): Promise<string> {
    const dir = tmpdir();
    const out = await this.run({
      cwd: dir,
      home: dir,
      env: [],
      args: ["--version"],
      timeout_ms: VERSION_TIMEOUT_MS,
    });
    if (out.status !== 0) {
      throw new CompatError("Io", `${this.#bin} --version exited with status ${String(out.status)}`);
    }
    return out.stdout.trim();
  }
}

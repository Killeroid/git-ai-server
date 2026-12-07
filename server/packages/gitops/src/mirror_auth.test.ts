// T07F1: `FetchOptions` of `Mirror.fetch` and `Mirror.openOrClone`: the token travels in the child's environment
// (never in argv, where any local user can read it with `ps`), and `signal` kills the git child.
import { execFileSync } from "node:child_process";
import { readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GitError } from "./errors.js";
import { DEFAULT_REFSPECS, Mirror } from "./mirror.js";
import { mirrorOf } from "./test-support/mirrors.js";
import { FixtureRepo, cleanupFixtures, tempDir } from "./test-support/repo.js";

vi.setConfig({ testTimeout: 30_000 });

const TOKEN = "ghs_ARGVSECRET0123456789"; // gitleaks:allow (a fake test credential)

/** Dumb-HTTP git server over one repo's `.git`, with a hook to delay or hang requests. */
class SlowServer {
  readonly authorizations: string[] = [];
  base = "";
  port = 0;
  hold: (req: IncomingMessage, res: ServerResponse, serve: () => void) => void = (_req, _res, serve) => {
    serve();
  };
  readonly #server: Server;

  constructor(gitDir: string) {
    this.#server = createServer((req, res) => {
      const auth = req.headers.authorization;
      if (auth === undefined) {
        res.writeHead(401, { "www-authenticate": 'Basic realm="git"' }).end();
        return;
      }
      this.authorizations.push(auth);
      const serve = (): void => {
        const path = join(
          gitDir,
          decodeURIComponent((req.url ?? "").replace(/^\/r\.git/, "").split("?")[0] ?? ""),
        );
        if (!statSync(path, { throwIfNoEntry: false })?.isFile()) {
          res.writeHead(404).end();
          return;
        }
        res.writeHead(200).end(readFileSync(path));
      };
      this.hold(req, res, serve);
    });
  }

  async start(): Promise<void> {
    await new Promise<void>((resolve) => {
      this.#server.listen(0, "127.0.0.1", resolve);
    });
    const addr = this.#server.address();
    this.port = addr !== null && typeof addr === "object" ? addr.port : 0;
    this.base = `http://127.0.0.1:${String(this.port)}/r.git`;
  }

  stop(): Promise<void> {
    this.#server.closeAllConnections();
    return new Promise((resolve) => {
      this.#server.close(() => {
        resolve();
      });
    });
  }
}

/** The command lines of every process on this machine that mention `needle`. */
function processesMentioning(needle: string): string[] {
  const all = execFileSync("ps", ["-axww", "-o", "command="], { encoding: "utf8" });
  return all.split("\n").filter((line) => line.includes(needle));
}

async function waitFor<T>(probe: () => T | undefined, timeout_ms = 10_000): Promise<T> {
  const start = performance.now();
  for (;;) {
    const v = probe();
    if (v !== undefined) return v;
    if (performance.now() - start > timeout_ms) throw GitError.io("condition not met");
    await new Promise<void>((resolve) => setTimeout(resolve, 25));
  }
}

let server: SlowServer;
let repo: FixtureRepo;

beforeEach(async () => {
  repo = FixtureRepo.init();
  repo.commit({ "a.txt": "one\n" }, "first");
  repo.git(["update-server-info"]);
  server = new SlowServer(join(repo.dir, ".git"));
  await server.start();
});

afterEach(async () => {
  await server.stop();
  cleanupFixtures();
});

describe("Mirror.fetch with auth and signal (T07F1)", () => {
  it("auth_token_travels_in_the_environment_not_in_argv", async () => {
    const { mirror } = await mirrorOf(repo);
    const next = repo.commit({ "b.txt": "two\n" }, "second");
    repo.git(["update-server-info"]);
    let slowed = false;
    server.hold = (_req, _res, serve) => {
      if (slowed) {
        serve();
        return;
      }
      slowed = true;
      setTimeout(serve, 1200); // one slow answer: time to look at `ps`
    };

    const done = mirror.fetch(server.base, DEFAULT_REFSPECS, { auth: { token: TOKEN } });
    const seen = await waitFor(() => {
      const lines = processesMentioning(`127.0.0.1:${String(server.port)}`);
      return lines.length > 0 ? lines : undefined;
    });
    await done;

    expect(seen.some((line) => line.includes("fetch"))).toBe(true);
    for (const line of seen) {
      expect(line).not.toContain(TOKEN);
      expect(line).not.toContain(Buffer.from(`x-access-token:${TOKEN}`).toString("base64"));
    }
    // the credential did reach the server, as a Basic header, and the fetch worked
    expect(server.authorizations.length).toBeGreaterThan(0);
    expect(
      server.authorizations.every(
        (a) => a === `basic ${Buffer.from(`x-access-token:${TOKEN}`).toString("base64")}`,
      ),
    ).toBe(true);
    expect(await mirror.hasCommit(next)).toBe(true);
    // and nothing was stored: no token in the mirror's config
    expect(readFileSync(join(mirror.path, "config"), "utf8")).not.toContain(TOKEN);
  });

  it("abort_kills_git_and_rejects_with_timeout", async () => {
    const { mirror } = await mirrorOf(repo);
    server.hold = () => {
      // never answers: the fetch hangs until it is aborted
    };
    const abort = new AbortController();
    const done = mirror.fetch(server.base, DEFAULT_REFSPECS, {
      auth: { token: TOKEN },
      signal: abort.signal,
    });
    const rejection = done.then(
      () => undefined,
      (error: unknown) => error,
    );
    await waitFor(() => (server.authorizations.length > 0 ? true : undefined));
    expect(processesMentioning(`127.0.0.1:${String(server.port)}`).length).toBeGreaterThan(0);

    abort.abort();
    const error = await rejection;
    expect(error).toBeInstanceOf(GitError);
    expect(error).toMatchObject({ code: "timeout" });
    // the git child and its remote-http helper are gone
    await waitFor(() =>
      processesMentioning(`127.0.0.1:${String(server.port)}`).length === 0 ? true : undefined,
    );
    // the mirror's own lock is free again: a plain fetch works
    server.hold = (_req, _res, serve) => {
      serve();
    };
    await mirror.fetch(server.base, DEFAULT_REFSPECS, { auth: { token: TOKEN } });
  });

  it("an_already_aborted_signal_rejects_at_once_and_open_or_clone_leaves_no_directory", async () => {
    const root = tempDir("gitops-abort-");
    const abort = new AbortController();
    abort.abort();
    const error = await Mirror.openOrClone(root, "abc", server.base, { signal: abort.signal }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(error).toMatchObject({ code: "timeout" });
    expect(Mirror.open(root, "abc")).toBeNull();
    expect(statSync(root).isDirectory()).toBe(true);
  });

  it("open_or_clone_with_auth_clones_over_http", async () => {
    const root = tempDir("gitops-auth-clone-");
    const mirror = await Mirror.openOrClone(root, "abc", server.base, { auth: { token: TOKEN } });
    expect(await mirror.hasCommit(repo.head())).toBe(true);
    expect(readFileSync(join(mirror.path, "config"), "utf8")).not.toContain(TOKEN);
  });
});

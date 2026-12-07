import { afterEach, describe, expect, it, vi } from "vitest";
import { GitError, redact } from "./errors.js";
import { checkRev, gitIn, runStatus } from "./runner.js";
import { FixtureRepo, cleanupFixtures, tempDir } from "./test-support/repo.js";

// Each test runs real git subprocesses; give them headroom when the whole workspace runs in parallel.
vi.setConfig({ testTimeout: 30_000 });

afterEach(cleanupFixtures);

describe("redaction", () => {
  it("redaction_covers_generic_url_credentials", () => {
    expect(redact("https://x-access-token:SECRET@github.com/a/b.git")).toBe(
      "https://x-access-token:***@github.com/a/b.git",
    );
    expect(redact("fatal: unable to access 'https://bob:p%40ss@example.com/x.git/'")).toBe(
      "fatal: unable to access 'https://bob:***@example.com/x.git/'",
    );
    expect(redact("ssh://git:hunter2@host:22/repo")).toBe("ssh://git:***@host:22/repo");
    expect(redact("https://example.com/no/credentials")).toBe("https://example.com/no/credentials");
  });

  it("GitError never keeps a credential in message, stderr or args", () => {
    const err = GitError.command(
      ["fetch", "https://u:TOPSECRET@h.io/x"],
      128,
      "fatal: https://u:TOPSECRET@h.io/x",
    );
    expect(JSON.stringify([err.message, err.stderr, err.args])).not.toContain("TOPSECRET");
    expect(err.message).toBe(
      "git fetch https://u:***@h.io/x failed with status 128: fatal: https://u:***@h.io/x",
    );
    expect(GitError.parse("bad").message).toBe("parse error: bad");
    expect(GitError.io("boom").message).toBe("io: boom");
    expect(GitError.timeout(["fetch"]).message).toBe("timeout running git fetch");
  });
});

describe("checkRev", () => {
  it("accepts shas, refs and HEAD-style revisions; rejects option-like and blank ones", () => {
    for (const ok of ["a".repeat(40), "refs/heads/main", "HEAD~2", "main^{commit}"])
      expect(() => {
        checkRev(ok);
      }).not.toThrow();
    for (const bad of ["", "-x", "--all", "a b", "a\nb"])
      expect(() => {
        checkRev(bad);
      }).toThrow(/parse error/);
  });
});

describe("command runner", () => {
  it("returns stdout of a successful command and the status of a failing one", async () => {
    const repo = FixtureRepo.init();
    expect(await gitIn(repo.dir, ["rev-parse", "--is-inside-work-tree"], 30_000)).toBe("true\n");
    const failed = await runStatus(repo.dir, ["rev-parse", "--verify", "--quiet", "nope"], 30_000);
    expect(failed.status).toBe(1);
    await expect(gitIn(repo.dir, ["rev-parse", "--verify", "nope"], 30_000)).rejects.toMatchObject({
      code: "command",
      status: 128,
    });
  });

  it("builds the environment from scratch but passes the proxy and CA variables through", async () => {
    const repo = FixtureRepo.init();
    vi.stubEnv("GITOPS_LEAK_CHECK", "leaky");
    vi.stubEnv("GIT_AUTHOR_NAME", "Leaky Env");
    vi.stubEnv("HTTPS_PROXY", "http://proxy.invalid:3128");
    vi.stubEnv("no_proxy", "mock-github");
    vi.stubEnv("SSL_CERT_FILE", "/tmp/ca.pem");
    try {
      // `!env` is a git alias run by git itself: it prints the environment git was started with
      const env = await gitIn(repo.dir, ["-c", "alias.dump=!env", "dump"], 30_000);
      expect(env).not.toContain("GITOPS_LEAK_CHECK");
      expect(env).not.toContain("Leaky Env");
      expect(env).toContain("HTTPS_PROXY=http://proxy.invalid:3128");
      expect(env).toContain("no_proxy=mock-github");
      expect(env).toContain("SSL_CERT_FILE=/tmp/ca.pem");
      expect(env).toContain("GIT_TERMINAL_PROMPT=0");
      expect(env).toMatch(/^HOME=.*gitai-gitops-home-\d+$/m);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("a run killed by its timeout throws code=timeout", async () => {
    const repo = FixtureRepo.init();
    const err = await gitIn(repo.dir, ["-c", "alias.slow=!sleep 3", "slow"], 200).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GitError);
    expect(err).toMatchObject({ code: "timeout" });
  });

  it("output above the limit throws code=io naming the limit", async () => {
    const repo = FixtureRepo.init();
    repo.commit({ "a.txt": "x".repeat(5000) }, "A");
    const err = await runStatus(repo.dir, ["show", "HEAD:a.txt"], 30_000, 1000).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: "io" });
    expect(err instanceof Error && err.message).toContain("1000");
  });

  it("a spawn failure (missing working directory) throws code=io", async () => {
    const missing = `${tempDir()}/does/not/exist`;
    await expect(gitIn(missing, ["status"], 30_000)).rejects.toMatchObject({ code: "io" });
  });
});

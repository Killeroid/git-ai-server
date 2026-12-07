import { createHash } from "node:crypto";
import { describe, expect, it } from "vitest";
import { defaultIgnorePatterns, ignoreMatcher, isIgnored } from "./ignore.js";
import { normalizeRepoUrl, urlKey } from "./repo.js";
import { claudeSessionKey } from "./session.js";

describe("repo URLs", () => {
  // ING-017: same result as the CLI; case preserved.
  it("repo_url_cases", () => {
    expect(normalizeRepoUrl("git@github.com:Acme/Alpha.git")).toBe("https://github.com/Acme/Alpha");
    expect(normalizeRepoUrl("https://user:tok@github.com:443/Acme/Alpha.git/")).toBe(
      "https://github.com/Acme/Alpha",
    );
    expect(normalizeRepoUrl("ssh://git@github.com/Acme/Alpha")).toBe("https://github.com/Acme/Alpha");
    expect(normalizeRepoUrl("not a url")).toBeNull();
  });

  // ING-017
  it("url_key_lowercases", () => {
    expect(urlKey("https://github.com/Acme/Alpha")).toBe("https://github.com/acme/alpha");
  });
});

describe("claudeSessionKey", () => {
  // OTL-017
  it("claude_session_key_vector", () => {
    const uuid = "cb947e5b-246e-4253-a953-631f7e464c6b";
    const expected = "s_" + createHash("sha256").update(`claude:${uuid}`).digest("hex").slice(0, 14);
    expect(claudeSessionKey(uuid)).toBe(expected);
  });
});

describe("ignore patterns", () => {
  const paths = ["Cargo.lock", "web/pnpm-lock.yaml", "src/main.rs"];

  // ATT-015
  it("ignore_defaults", () => {
    const patterns = defaultIgnorePatterns();
    expect(paths.map((path) => isIgnored(path, patterns))).toStrictEqual([true, true, false]);
  });

  // ATT-015, 09 section 10 G54
  it("ignore_matcher_agrees_with_is_ignored", () => {
    const patterns = defaultIgnorePatterns();
    const matcher = ignoreMatcher(patterns);
    expect(paths.map((path) => matcher.isIgnored(path))).toStrictEqual(
      paths.map((path) => isIgnored(path, patterns)),
    );
  });
});

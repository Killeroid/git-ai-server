// T38 unit tests for the push-driven production providers (PRD-004, PRD-005, PRD-006). The database and mirror
// paths (`onPush` end to end, run twice) are covered by tests/e2e/test_T38_providers.py.
import type { Uuid } from "@gitai/core";
import { describe, expect, it } from "vitest";
import { globMatches, signalOf, type PushRef } from "./production.js";

const ZERO = "0".repeat(40);
const SHA = "a".repeat(40);
const PUSH_ID = "01920000-0000-7000-8000-0000000000aa" as Uuid;

function push(ref_name: string, before_sha = ZERO, after_sha = SHA): PushRef {
  return { ref_name, before_sha, after_sha };
}

describe("production providers", () => {
  // PRD-004
  it("glob_matches", () => {
    expect(globMatches("v*", "v1.2.0")).toBe(true);
    expect(globMatches("v*", "release-1")).toBe(false);
    expect(globMatches("release-?.?", "release-1.2")).toBe(true);
    expect(globMatches("release-?.?", "release-12.2")).toBe(false);
    // only * and ? are special: a dot is a dot, and matching is anchored and case-sensitive
    expect(globMatches("v1.2", "v1x2")).toBe(false);
    expect(globMatches("v*", "V1")).toBe(false);
    expect(globMatches("v*", "xv1")).toBe(false);
    expect(globMatches("a+b", "a+b")).toBe(true);
    expect(globMatches("a/*", "a/b/c")).toBe(true);
    expect(globMatches("*", "")).toBe(true);
    expect(globMatches("a*b*c", "aXbYbZc")).toBe(true);
    expect(globMatches("a*b*c", "aXbYbZ")).toBe(false);
    expect(globMatches("v?", "v")).toBe(false);
    expect(globMatches("", "")).toBe(true);
    expect(globMatches("", "x")).toBe(false);
  });

  // PRD-004: a pusher chooses the tag name, so a pattern with many stars must not stall the event loop
  it("glob_pathological_pattern_is_fast", () => {
    const pattern = `${"*a".repeat(49)}*b`; // 100 characters
    const name = "a".repeat(100_000);
    const started = performance.now();
    expect(globMatches(pattern, name)).toBe(false);
    expect(globMatches(pattern, `${name}b`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(2_000);
  });

  // PRD-006
  it("on_push_no_config_noop", () => {
    for (const p of [push("refs/tags/v1.0.0"), push("refs/heads/release", SHA), push("refs/heads/main")]) {
      expect(signalOf("github_deployments", {}, p, PUSH_ID)).toBeNull();
      expect(signalOf("api", {}, p, PUSH_ID)).toBeNull();
    }
  });

  // PRD-004
  it("release_tag_signal", () => {
    const params = { tag_pattern: "v*" };
    expect(signalOf("release_tag", params, push("refs/tags/v1.0.0"), PUSH_ID)).toEqual({
      provider: "release_tag",
      external_id: "v1.0.0",
      ref: "refs/tags/v1.0.0",
    });
    expect(signalOf("release_tag", params, push("refs/tags/nightly-5"), PUSH_ID)).toBeNull();
    // a branch push, a tag deletion and a re-push of an existing tag are not a new release
    expect(signalOf("release_tag", params, push("refs/heads/v1"), PUSH_ID)).toBeNull();
    expect(signalOf("release_tag", params, push("refs/tags/v1.0.0", SHA, ZERO), PUSH_ID)).toBeNull();
    expect(signalOf("release_tag", params, push("refs/tags/v1.0.0", SHA, SHA), PUSH_ID)).toBeNull();
    expect(signalOf("release_tag", {}, push("refs/tags/v1.0.0"), PUSH_ID)).toBeNull();
  });

  // PRD-005
  it("branch_signal", () => {
    const params = { branch: "release" };
    expect(signalOf("branch", params, push("refs/heads/release", SHA, "b".repeat(40)), PUSH_ID)).toEqual({
      provider: "branch",
      external_id: PUSH_ID,
      ref: "refs/heads/release",
    });
    expect(signalOf("branch", params, push("refs/heads/release-2"), PUSH_ID)).toBeNull();
    expect(signalOf("branch", params, push("refs/heads/main"), PUSH_ID)).toBeNull();
    expect(signalOf("branch", params, push("refs/heads/release", SHA, ZERO), PUSH_ID)).toBeNull();
    expect(signalOf("branch", {}, push("refs/heads/release"), PUSH_ID)).toBeNull();
  });
});

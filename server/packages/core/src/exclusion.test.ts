// T16 unit tests of the prompt-exclusion matcher. ING-011 (globs, case-insensitive, `*` crosses `/`).
import { describe, expect, it } from "vitest";
import { ExclusionMatcher } from "./exclusion.js";

describe("exclusion", () => {
  // ING-011
  it("exclusion_glob", () => {
    const m = new ExclusionMatcher(["https://github.com/acme/secret-*"]);
    expect(m.isExcluded("https://github.com/Acme/Secret-Payments")).toBe(true);
    expect(m.isExcluded("https://github.com/acme/alpha")).toBe(false);
    const any = new ExclusionMatcher(["*/secret-*"]);
    expect(any.isExcluded("https://github.com/acme/secret-x")).toBe(true);
    expect(any.isExcluded("https://github.com/acme/public-x")).toBe(false);
  });

  it("exclusion_escapes_regex_metacharacters", () => {
    const m = new ExclusionMatcher(["https://github.com/acme/a.b+(c)"]);
    expect(m.isExcluded("https://github.com/acme/a.b+(c)")).toBe(true);
    expect(m.isExcluded("https://github.com/acme/aXb+(c)")).toBe(false);
  });

  it("exclusion_star_crosses_slash_and_is_anchored", () => {
    const m = new ExclusionMatcher(["*/payments-*"]);
    expect(m.isExcluded("https://github.com/acme/team/payments-core")).toBe(true);
    expect(m.isExcluded("https://github.com/acme/payments")).toBe(false);
    const exact = new ExclusionMatcher(["https://github.com/acme/alpha"]);
    expect(exact.isExcluded("https://github.com/acme/alpha-extra")).toBe(false);
  });

  // R1: no backtracking blow-up, and an over-long URL fails closed
  it("exclusion_linear_time_on_many_stars", () => {
    const m = new ExclusionMatcher(["*a*a*a*a*a*a*a*b"]);
    const started = performance.now();
    expect(m.isExcluded("a".repeat(2000))).toBe(false);
    const three = new ExclusionMatcher(["*acme*secret*x*"]);
    expect(three.isExcluded(`https://example.test/${"acme".repeat(500)}`)).toBe(false);
    expect(performance.now() - started).toBeLessThan(100);
  });

  it("exclusion_over_long_url_is_excluded", () => {
    const m = new ExclusionMatcher(["*acme*secret*x*"]);
    const started = performance.now();
    expect(m.isExcluded(`https://example.test/${"y".repeat(20_000)}`)).toBe(true);
    expect(performance.now() - started).toBeLessThan(100);
    expect(new ExclusionMatcher([]).isExcluded("x".repeat(2049))).toBe(true);
    expect(new ExclusionMatcher(["nomatch"]).isExcluded("x".repeat(2048))).toBe(false);
  });

  it("exclusion_star_edge_cases", () => {
    expect(new ExclusionMatcher(["a*b*c"]).isExcluded("aXbYbZc")).toBe(true);
    expect(new ExclusionMatcher(["a*b*c"]).isExcluded("aXbYbZ")).toBe(false);
    expect(new ExclusionMatcher(["**"]).isExcluded("anything")).toBe(true);
    expect(new ExclusionMatcher(["*b"]).isExcluded("abab")).toBe(true);
  });

  it("exclusion_empty_list_excludes_nothing", () => {
    expect(new ExclusionMatcher([]).isExcluded("https://github.com/acme/alpha")).toBe(false);
  });
});

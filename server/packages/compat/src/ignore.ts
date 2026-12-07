import { call } from "./errors.js";
import { native } from "./native.js";

/** A compiled upstream ignore matcher (09 section 10 G54): build once, check many paths. */
export interface IgnoreMatcher {
  isIgnored(path: string): boolean;
}

/** Upstream `default_ignore_patterns` (ATT-015). */
export function defaultIgnorePatterns(): string[] {
  return call(() => native.defaultIgnorePatterns());
}

export function ignoreMatcher(patterns: string[]): IgnoreMatcher {
  const matcher = call(() => new native.IgnoreMatcher(patterns));
  return { isIgnored: (path) => call(() => matcher.isIgnored(path)) };
}

/** `ignoreMatcher(patterns).isIgnored(path)`; build the matcher once when checking many paths. */
export function isIgnored(path: string, patterns: string[]): boolean {
  return ignoreMatcher(patterns).isIgnored(path);
}

// Owned by T16. The prompt-exclusion matcher (D25, 09 section 10 C1, G6, G26, G37 item 7). T17 and T40 use it too.
import { z } from "zod";
import { withOrg } from "./db/index.js";
import type { Db } from "./db/index.js";
import type { Uuid } from "./ids.js";
import { value } from "./settings.js";
import type { Stores } from "./stores.js";

const CACHE_MS = 60_000;
const patternList = z.array(z.string());

/** Longer URLs are never matched: they count as excluded (fail closed), so a client cannot make matching costly. */
const MAX_URL_LENGTH = 2048;

/** Linear glob match, greedy with a backtrack to the last `*`: O(text * pattern) worst case, no regex. */
function globMatch(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (pattern[p] === "*") {
      star = p;
      p += 1;
      mark = t;
    } else if (p < pattern.length && pattern[p] === text[t]) {
      p += 1;
      t += 1;
    } else if (star >= 0) {
      p = star + 1;
      mark += 1;
      t = mark;
    } else {
      return false;
    }
  }
  while (pattern[p] === "*") {
    p += 1;
  }
  return p === pattern.length;
}

/** Case-insensitive globs over a normalised repo URL; `*` matches any characters, `/` included (ING-011, G6). */
export class ExclusionMatcher {
  private readonly patterns: string[];

  constructor(patterns: string[]) {
    this.patterns = patterns.map((pattern) => pattern.toLowerCase());
  }

  isExcluded(repo_url: string): boolean {
    if (repo_url.length > MAX_URL_LENGTH) {
      return true;
    }
    const url = repo_url.toLowerCase();
    return this.patterns.some((pattern) => globMatch(pattern, url));
  }
}

interface Cached {
  at: number;
  matcher: ExclusionMatcher;
}
const cache = new WeakMap<Db, Map<Uuid, Cached>>();

/**
 * The matcher of the org's effective `prompt_exclusion_patterns` (09 section 10 G37 item 7), cached per org for
 * 60 s counted on the `now` argument, so a changed list applies to new uploads within a minute (ING-011).
 */
export async function currentMatcher(
  stores: Pick<Stores, "pg">,
  org: Uuid,
  now: Date,
): Promise<ExclusionMatcher> {
  const perDb = cache.get(stores.pg) ?? new Map<Uuid, Cached>();
  cache.set(stores.pg, perDb);
  const hit = perDb.get(org);
  if (hit !== undefined && now.getTime() - hit.at >= 0 && now.getTime() - hit.at < CACHE_MS) {
    return hit.matcher;
  }
  const patterns = await withOrg(stores, org, (tx) =>
    value(tx, org, "prompt_exclusion_patterns", patternList),
  );
  const matcher = new ExclusionMatcher(patterns);
  perDb.set(org, { at: now.getTime(), matcher });
  return matcher;
}

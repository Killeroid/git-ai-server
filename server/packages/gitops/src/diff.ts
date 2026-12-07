import type { IgnoreMatcher } from "@gitai/compat";
import { GitError } from "./errors.js";
import type { FileLines } from "./types.js";

const UNIFIED_HUNK = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;
const COMBINED_HUNK = /^(@{3,}) ((?:-\d+(?:,\d+)? )+)\+(\d+)(?:,(\d+))? \1$/;
const SPECIAL_MODE = /^(?:(?:new file mode|new mode) |index \S+ )(120000|160000)$/;
const ESCAPES: Record<string, number> = { a: 7, b: 8, f: 12, n: 10, r: 13, t: 9, v: 11, '"': 34, "\\": 92 };

const mismatch = (): GitError => GitError.parse("hunk line counts do not match its header");

/** Decodes git's C-style quoted path (`"b/d\303\274.txt"`): escapes and octal bytes, then UTF-8. */
function unquote(quoted: string): string {
  if (quoted.length < 2 || !quoted.endsWith('"')) throw GitError.parse("unterminated quoted path");
  const parts: Buffer[] = [];
  for (const m of quoted.slice(1, -1).matchAll(/\\([0-7]{3}|.)|([^\\]+)/gs)) {
    const [, escape, literal] = m;
    if (literal !== undefined) parts.push(Buffer.from(literal, "utf8"));
    else if (escape !== undefined && /^[0-7]{3}$/.test(escape))
      parts.push(Buffer.from([parseInt(escape, 8)]));
    else {
      const byte = escape === undefined ? undefined : ESCAPES[escape];
      if (byte === undefined) throw GitError.parse(`unknown escape in quoted path: ${quoted}`);
      parts.push(Buffer.from([byte]));
    }
  }
  return Buffer.concat(parts).toString("utf8");
}

/** The new path from the text after `+++ `: `null` for `/dev/null` (a deleted file). */
function newPath(raw: string): string | null {
  if (raw === "/dev/null") return null;
  // git appends a TAB to the name when it contains a space
  const name = raw.startsWith('"') ? unquote(raw) : raw.endsWith("\t") ? raw.slice(0, -1) : raw;
  return name.startsWith("b/") ? name.slice(2) : name;
}

/** Collects the added lines of one file at a time and applies the caller's matcher once per file. */
class Collector {
  private readonly files = new Map<string, Set<number>>();
  private path: string | null = null;
  private skip = false;
  private lines: number[] = [];

  constructor(private readonly matcher: IgnoreMatcher) {}

  start(): void {
    this.finish();
    this.path = null;
    this.skip = false;
    this.lines = [];
  }

  setPath(raw: string): void {
    this.path = newPath(raw);
    if (this.path === null) this.skip = true;
  }

  skipFile(): void {
    this.skip = true;
  }

  add(line: number): void {
    this.lines.push(line);
  }

  finish(): void {
    const { path } = this;
    if (path === null || this.skip || this.lines.length === 0 || this.matcher.isIgnored(path)) return;
    const set = this.files.get(path) ?? new Set<number>();
    for (const line of this.lines) set.add(line);
    this.files.set(path, set);
  }

  result(): FileLines[] {
    this.finish();
    return [...this.files]
      .map(([path, set]) => ({ path, lines: [...set].sort((a, b) => a - b) }))
      .sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }
}

/**
 * Added line numbers (in the new file) from `git diff -U0 --no-color` output. Hunk state is tracked from
 * the header counts, so a content line that itself starts with `+++` is body, not a header.
 */
export function parseUnifiedDiff(text: string, matcher: IgnoreMatcher): FileLines[] {
  const out = new Collector(matcher);
  let oldLeft = 0;
  let newLeft = 0;
  let next = 0;
  for (const line of text.split("\n")) {
    if (oldLeft > 0 || newLeft > 0) {
      if (line.startsWith("-") && oldLeft > 0) oldLeft--;
      else if (line.startsWith("+") && newLeft > 0) {
        newLeft--;
        out.add(next++);
      } else if (!line.startsWith("\\")) throw mismatch();
      continue;
    }
    if (line.startsWith("diff --git ")) out.start();
    else if (line.startsWith("+++ ")) out.setPath(line.slice(4));
    else if (line.startsWith("Binary files ") || SPECIAL_MODE.test(line)) out.skipFile();
    else if (line.startsWith("@@ ")) {
      const m = UNIFIED_HUNK.exec(line);
      if (m === null) throw GitError.parse(`bad hunk header: ${line}`);
      oldLeft = m[2] === undefined ? 1 : Number(m[2]);
      newLeft = m[4] === undefined ? 1 : Number(m[4]);
      next = Number(m[3]);
    } else if (line.startsWith("+") || (line.startsWith("-") && !line.startsWith("--- "))) throw mismatch();
  }
  if (oldLeft > 0 || newLeft > 0) throw mismatch();
  return out.result();
}

/**
 * Lines new versus every parent from `git diff-tree --cc -U0 -p` output. Every body line starts with one
 * prefix character per parent (` `, `+` or `-`); a line is in the result when no prefix is `-`, and is new
 * versus every parent (a conflict resolution) when every prefix is `+`.
 */
export function parseCombinedDiff(text: string, matcher: IgnoreMatcher): FileLines[] {
  const out = new Collector(matcher);
  let parents = 0;
  let inHunk = false;
  let newLeft = 0;
  let next = 0;
  for (const line of text.split("\n")) {
    if (inHunk && line !== "" && " +-\\".includes(line.charAt(0))) {
      if (line.startsWith("\\")) continue;
      const prefix = line.slice(0, parents);
      if (prefix.length < parents || /[^ +-]/.test(prefix))
        throw GitError.parse(`bad combined diff line: ${line}`);
      if (prefix.includes("-")) continue;
      if (newLeft <= 0) throw mismatch();
      newLeft--;
      if (!/[ -]/.test(prefix)) out.add(next);
      next++;
      continue;
    }
    if (inHunk) {
      if (newLeft !== 0) throw mismatch();
      inHunk = false;
    }
    if (line.startsWith("diff --cc ") || line.startsWith("diff --combined ")) out.start();
    else if (line.startsWith("+++ ")) out.setPath(line.slice(4));
    else if (line.startsWith("Binary files ")) out.skipFile();
    else if (line.startsWith("@@@")) {
      const m = COMBINED_HUNK.exec(line);
      const ranges = m?.[2]?.trim().split(" ").length;
      if (m?.[1] === undefined || ranges !== m[1].length - 1) {
        throw GitError.parse(`bad combined hunk header: ${line}`);
      }
      parents = ranges;
      newLeft = m[4] === undefined ? 1 : Number(m[4]);
      next = Number(m[3]);
      inHunk = true;
    }
  }
  if (inHunk && newLeft !== 0) throw mismatch();
  return out.result();
}

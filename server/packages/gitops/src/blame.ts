import { GitError } from "./errors.js";
import type { BlameLine } from "./types.js";

const HEADER = /^([0-9a-f]{40,64}) (\d+) (\d+)(?: \d+)?$/;

/** Sorted, de-duplicated line numbers grouped into inclusive contiguous `[first, last]` ranges. */
export function blameRanges(lines: number[]): [number, number][] {
  const ranges: [number, number][] = [];
  for (const line of [...new Set(lines)].sort((a, b) => a - b)) {
    const last = ranges[ranges.length - 1];
    if (last !== undefined && last[1] + 1 === line) last[1] = line;
    else ranges.push([line, line]);
  }
  return ranges;
}

/**
 * Parses `git blame --line-porcelain`: each block is `<sha> <orig_line> <final_line> [<count>]`, then
 * `key value` lines including `filename <path>`, then the content line, which starts with a TAB.
 */
export function parseBlame(text: string): BlameLine[] {
  const out: BlameLine[] = [];
  let head: { sha: string; orig: number; final: number } | null = null;
  let path: string | null = null;
  for (const line of text.split("\n")) {
    if (head === null) {
      if (line === "") continue;
      const m = HEADER.exec(line);
      if (m?.[1] === undefined) throw GitError.parse(`unexpected blame output: ${line.slice(0, 80)}`);
      head = { sha: m[1], orig: Number(m[2]), final: Number(m[3]) };
      path = null;
    } else if (line.startsWith("\t")) {
      if (path === null) throw GitError.parse("blame block without a filename");
      out.push({ final_line: head.final, orig_commit: head.sha, orig_line: head.orig, orig_path: path });
      head = null;
    } else if (line.startsWith("filename ")) path = line.slice("filename ".length);
  }
  if (head !== null) throw GitError.parse("truncated blame output");
  return out.sort((a, b) => a.final_line - b.final_line);
}

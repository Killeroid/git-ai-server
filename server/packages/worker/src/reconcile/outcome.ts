// Owned by T33. The one result line the pinned `git-ai ci local merge|sync` prints (upstream
// `src/commands/ci_handlers.rs` `print_ci_result`), as a discriminated union (09 section 5.0). Nothing of the CLI's
// logic is re-implemented here (D7): only its printed outcome is read.

export type CiResult =
  | { kind: "authorship_rewritten" }
  | { kind: "already_exists" }
  | { kind: "skipped_simple_merge" }
  | { kind: "fork_notes_preserved" }
  | { kind: "skipped_fast_forward" }
  | { kind: "sync_authorship_rewritten"; n: number }
  | { kind: "skipped_non_rebase_sync" }
  | { kind: "skipped_existing_sync_notes" }
  | { kind: "no_authorship_available" };

const PREFIXES = ["Local CI (merge): ", "Local CI (sync): "];

const FIXED: Record<string, CiResult> = {
  "authorship rewritten successfully": { kind: "authorship_rewritten" },
  "authorship already exists": { kind: "already_exists" },
  "skipped simple merge (authorship preserved)": { kind: "skipped_simple_merge" },
  "fork notes preserved": { kind: "fork_notes_preserved" },
  "skipped fast-forward merge": { kind: "skipped_fast_forward" },
  "skipped non-rebase PR sync": { kind: "skipped_non_rebase_sync" },
  "skipped PR sync with existing authorship": { kind: "skipped_existing_sync_notes" },
  "no AI authorship to track (pre-git-ai commits or human-only code)": { kind: "no_authorship_available" },
};

const REBASED = /^authorship rewritten successfully for (\d+) rebased commits$/;

function parseLine(text: string): CiResult | null {
  const fixed = FIXED[text];
  if (fixed !== undefined) {
    return fixed;
  }
  const m = REBASED.exec(text);
  return m?.[1] === undefined ? null : { kind: "sync_authorship_rewritten", n: Number(m[1]) };
}

/**
 * The result of a `git-ai ci local` run from its stdout, or null when no line carries a known result. The CLI prints
 * progress lines before the result, so the last prefixed line counts.
 */
export function parseCiResult(stdout: string): CiResult | null {
  const lines = stdout.split("\n").map((l) => l.trimEnd());
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i] ?? "";
    const prefix = PREFIXES.find((p) => line.startsWith(p));
    if (prefix !== undefined) {
      return parseLine(line.slice(prefix.length));
    }
  }
  return null;
}

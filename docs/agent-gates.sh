#!/usr/bin/env bash
# Planning-side gate for a build task (not a build-task file; see docs/agent-starter.md).
# Usage: docs/agent-gates.sh <TASK_ID> [owned-globs-file]
#   Run from the task's worktree, on a COMMITTED tree. Exits non-zero on the first failed check.
#   owned-globs-file: one path prefix or exact path per line (the task's "You own" list plus
#   docs/handoffs/<ID>.md). If omitted, the ownership check is skipped and reported as SKIPPED.
set -uo pipefail

ID="${1:?task id, e.g. T14}"
OWNED="${2:-}"
BASE="${BASE_REF:-main}"
fail=0
say() { printf '%s\n' "$*"; }
bad() { say "FAIL: $*"; fail=1; }

say "== $ID gate on $(git rev-parse --short HEAD) (branch $(git branch --show-current)) =="

# 1. Committed tree
if [ -n "$(git status --porcelain)" ]; then bad "working tree is not clean; commit first"; git status --short; fi

CHANGED=$(git diff --name-only "$BASE"...HEAD)
[ -n "$CHANGED" ] || bad "no changes against $BASE"

# 2. Ownership
if [ -n "$OWNED" ] && [ -f "$OWNED" ]; then
  while IFS= read -r f; do
    ok=0
    while IFS= read -r o; do
      [ -z "$o" ] && continue
      case "$f" in "$o"|"$o"*) ok=1; break;; esac
    done < "$OWNED"
    [ "$ok" = 1 ] || bad "file outside ownership list: $f (registration lines need a note in the hand-off)"
  done <<< "$CHANGED"
else
  say "SKIPPED: ownership check (no owned-globs file)"
fi

# 3. Forbidden TypeScript patterns in added lines (AGENTS.md section 4 item 2.3)
TS=$(git diff -U0 "$BASE"...HEAD -- '*.ts' '*.tsx' ':!*.d.ts' ':!*.generated.ts' ':!server/packages/core/src/clock.ts' | grep -E '^\+[^+]' || true)
chk() { # name, regex
  if printf '%s\n' "$TS" | grep -E "$2" >/dev/null 2>&1; then bad "forbidden pattern: $1"; printf '%s\n' "$TS" | grep -En "$2" | head -5; fi
}
chk "any type"            ':[[:space:]]*any([^A-Za-z0-9_]|$)|<any>|as any|any\[\]'
chk "@ts-ignore"          '@ts-ignore|@ts-nocheck'
chk "console.*"           'console\.(log|warn|error|info|debug)'
chk "bare new Date()"     'new Date\(\)'
chk "bare Date.now()"     'Date\.now\(\)'
chk "TODO/placeholder"    '//[[:space:]]*TODO|throw new Error\("TODO'
chk "non-null assertion"  '[A-Za-z0-9_\)\]]![.\[\)]'
# Tool config files (vitest.config.ts etc.) must default-export; AGENTS.md section 6 allows that.
if git diff -U0 "$BASE"...HEAD -- '*.ts' '*.tsx' ':!*.d.ts' ':!*.config.ts' ':!*.config.mts' ':!next-env.d.ts' ':!web/src/app/**' | grep -E '^\+[^+].*export default' >/dev/null; then bad "forbidden pattern: default export"; fi

# 4. Hand-off exists
[ -f "docs/handoffs/$ID.md" ] || bad "docs/handoffs/$ID.md missing"

# 5. Real checks (skip cleanly if the repo has no packages yet, i.e. before T01 merges)
if [ -f package.json ]; then
  # test:unit by default. `task test` also runs test:integration, which needs the stores and the
  # api `migrate` subcommand (T08); set GATE_INTEGRATION=1 once those exist.
  TESTS="test:unit"; [ "${GATE_INTEGRATION:-0}" = 1 ] && TESTS="test"
  for t in fmt lint "$TESTS"; do
    say "-- task $t"
    task "$t" || bad "task $t failed"
  done
  say "-- task secrets:scan"; task secrets:scan || bad "secrets:scan failed"
else
  say "SKIPPED: task fmt/lint/test (no package.json yet; expected only for T01)"
fi

if [ "$fail" = 0 ]; then say "== GATE PASS for $ID at $(git rev-parse HEAD) =="; else say "== GATE FAIL for $ID =="; exit 1; fi

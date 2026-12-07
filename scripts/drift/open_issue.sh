#!/usr/bin/env bash
# Open or update the single upstream-drift GitHub issue (T44, CMP-011).
# Usage: scripts/drift/open_issue.sh <head_sha> <latest_tag> <pinned_tag> <diff_file> <junit_file>
#   DRY_RUN=1 prints the issue body and exits 0 without calling gh.
# The body has four sections: Upstream HEAD, Release tags, Contract path changes, Failing tests.
set -euo pipefail

head_sha="${1:?usage: open_issue.sh <head_sha> <latest_tag> <pinned_tag> <diff_file> <junit_file>}"
latest_tag="${2:?latest_tag}"
pinned_tag="${3:?pinned_tag}"
diff_file="${4:?diff_file}"
junit_file="${5:?junit_file}"
pinned_sha="cb36be43183841dfb378921eeb167469732667ce" # 09 section 1 and TS23: release v1.7.7

failing_tests() {
  if [ ! -s "$junit_file" ]; then
    echo "no test results"
    return
  fi
  uv run --no-project python -c '
import sys
import xml.etree.ElementTree as ET

names = []
for case in ET.parse(sys.argv[1]).getroot().iter("testcase"):
    if case.find("failure") is not None or case.find("error") is not None:
        names.append(case.get("classname", "") + "::" + case.get("name", ""))
print("\n".join("- " + n for n in names) if names else "no failing tests")
' "$junit_file"
}

if [ "$latest_tag" = "$pinned_tag" ]; then
  tags_note="The pinned release is the latest upstream release."
else
  tags_note="A newer upstream release exists. Read the contract path changes below before proposing a bump of the pin (a human decision)."
fi

if [ -s "$diff_file" ]; then
  diff_text="$(cat "$diff_file")"
else
  diff_text="no changes in the contract paths"
fi

tests_text="$(failing_tests)"

# The fingerprint covers what makes a run different for a reader: both tags, the contract diff and the failing
# tests (not the HEAD sha, which moves every week). An open issue gets a comment only when it changed.
sha256() { if command -v sha256sum > /dev/null; then sha256sum; else shasum -a 256; fi; }
fingerprint="$(printf '%s\n' "$latest_tag" "$pinned_tag" "$diff_text" "$tests_text" | sha256 | cut -d' ' -f1)"

body="## Upstream HEAD

\`$head_sha\`

## Release tags

- Latest upstream tag: \`$latest_tag\`
- Pinned (PINNED_VERSION): \`$pinned_tag\` (commit \`$pinned_sha\`)

$tags_note

## Contract path changes

Since the pinned commit (stat of the paths in scripts/drift/contract_paths.txt):

\`\`\`
$diff_text
\`\`\`

## Failing tests

$tests_text

<!-- drift-fingerprint: $fingerprint -->"

if [ "${DRY_RUN:-0}" = "1" ]; then
  printf '%s\n' "$body"
  exit 0
fi

repo="${GITHUB_REPOSITORY:?GITHUB_REPOSITORY is required (owner/name)}"
existing="$(gh issue list --repo "$repo" --label upstream-drift --state open --json number -q '.[0].number // empty')"
[ "$existing" = "null" ] && existing=""
if [ -z "$existing" ]; then
  gh label create upstream-drift --repo "$repo" --force
  printf '%s\n' "$body" | gh issue create --repo "$repo" --label upstream-drift --title "Upstream git-ai drift detected" --body-file -
  exit 0
fi

# The latest text on the issue (the last comment, or the issue body when there is none).
last="$(gh issue view "$existing" --repo "$repo" --json body,comments -q '([.body] + [.comments[].body]) | last')"
if printf '%s' "$last" | grep -qF "drift-fingerprint: $fingerprint"; then
  echo "issue #$existing already reports this state; no comment"
  exit 0
fi
printf '%s\n' "$body" | gh issue comment "$existing" --repo "$repo" --body-file -

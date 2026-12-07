# T07 — `@gitai/gitops`: mirrors, rev-list, diffs, blame

> Incorporates 09 §10 amendments: A1, D7, G54, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M0 |
| Wave | 2 |
| Size | M |
| Depends on | T01, T06 |
| Blocks | T23 |
| Implements | ATT-001 (partly: `revListNew` full ancestry), ATT-015 (partly: `addedLines`, `combinedAddedLines`), ATT-023 (partly: `isAncestor`, `revListNew` for dropped commits), ATT-025 (partly: `blame -M -C`), FUN-002 (partly: `netAddedLines`, `blame`), REC-008 (partly: `worktreeClone` with remote `origin`) |
| Branch | `task/T07-gitops` |

**Goal:** A small, well-tested TypeScript library (`@gitai/gitops`) that does every git operation the worker needs by running the `git` CLI (`node:child_process`, argument arrays only): bare mirrors, newly landed commits, commit metadata and trailers, exact added-line numbers (per commit, combined diff for merges, net for a PR), blame with move/copy detection, file contents, and throwaway clones for the git-ai CLI.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/gitops test` exits 0 locally and in CI.

## Goal
A small, well-tested TypeScript library that does every git operation the worker needs, by running the `git` command-line tool: keep bare mirror clones of GitHub repos, list newly landed commits, read commit metadata and trailers, compute added line numbers (per commit, for merge commits via the combined diff, and net for a PR), blame lines back to their origin with move/copy detection, find the default-branch commit at a date, read a file at a revision, and make throwaway working clones for the git-ai CLI. Every higher-level feature (landed attribution, review-comment attribution, PR snapshots, reconciliation) is built on these functions, so their line numbers must be exactly right.

## What already exists and what changes
T07 was built once in Rust (`gitai-gitops`). No seeded files belong to this task: everything under `server/packages/gitops/` is new TypeScript. Every git command, flag, parsing rule, edge case and test case of the Rust build is preserved. Lessons recorded in the Rust-era hand-off are folded into the steps below (proxy variables, symlink and submodule detection, lock held while creating a mirror, `fileContent` when the revision is missing, revision check, the default-branch caveat).

## Read first
- SPECS.md §11 (ATT-001, ATT-015, ATT-023, ATT-025), §13 (FUN-002), §12 (REC-008).
- `docs/09-build-contracts.md` §5.0 (mapping), §5.4 (`ignoreMatcher`), §5.5 (interface — implement exactly; additions below), §9, §10 D7, G54, TS8.
- `docs/03-architecture.md` §3.6 (`pr_snapshot`: net diff, blame), §3.7 (landed scan: full ancestry, combined diff for merges), §3.8 (blame `-M -C`).
- `docs/07-metrics.md` §1.2 (what a "line" is).
- `docs/02-decisions.md` D36.

## Context
- Use the `git` CLI through `node:child_process` (`execFile` or `spawn` with an **argument array**, never a shell string, never `shell: true`), and never a git library: we need `git blame -M -C` behaviour, combined diffs and exact rename handling that only the CLI provides.
- Git version in the worker image is Debian bookworm's (2.39). Don't use options newer than 2.39.
- **Line** (07 §1.2): an added line in the commit's diff against its **first parent**; for merge commits, a line in the **combined diff** that is new compared with **every** parent (conflict resolution); files matching git-ai's ignore patterns are excluded. Line numbers are 1-based numbers in the **new** version of the file.
- Remote URLs contain short-lived tokens (`https://x-access-token:<token>@github.com/...`). **Never store a URL with a token in git config.** Pass the URL on the command line of each `git fetch`.
- Mirrors live under `MIRROR_ROOT` as `<root>/<repo_id>.git` (bare).
- Ignore patterns: use `ignoreMatcher` from `@gitai/compat` (T06; 09 §10 G54). **Build the matcher once per call** of `addedLines`, `combinedAddedLines` or `netAddedLines` (not once per file), and filter every file with it. Never use the upstream git-ai matcher directly and never re-implement the pattern matching in TypeScript (09 §10.8 TS2). T06 is in the same wave and may not be merged yet: until it is, code against the `IgnoreMatcher` interface in 09 §5.4 (the diff parser takes a matcher argument, so its unit tests use a small fake), and mark only the tests that need the real addon `it.skip("needs T06: <test name>")`; list them in hand-off notes.
- Package name `@gitai/gitops` (directory `server/packages/gitops`, 09 §10.8 TS1). Commands run through `pnpm --filter @gitai/gitops …` from the repo root.
- Time is passed as `Date` and `timeout_ms` numbers (09 §5.0). The library never reads the clock (TS6).

## You own
- `server/packages/gitops/**` (replaces T01's skeleton), including its `package.json` (a workspace dependency on `@gitai/compat` and the `pino` dependency for debug logging are in the package list of 09 §1; if T01's skeleton lacks them, add them in this file and say so in hand-off notes; see open questions).

## Interfaces you provide
09 §5.5 exactly, plus the D7 additions (09 §10 D7 requires them; 09 §5.5 as written does not list them, see open questions). Spelling follows 09 §5.0: `snake_case` Rust names become `camelCase`; property names of data objects are unchanged.

```ts
export class GitError extends Error {
  code: "command" | "parse" | "io" | "timeout";   // the original four variants
  stderr: string;                                  // redacted
  args: string[];                                  // redacted
  status: number | null;                           // exit status for "command"
}
// message formats: command: `git <args> failed with status <n>: <stderr>`; parse: `parse error: <msg>`; io: `io: <msg>`; timeout: `timeout running git <args>`.

export class Mirror {
  readonly path: string;
  static openOrClone(root: string, repo_id: Uuid, remote_url: string): Promise<Mirror>;
  static open(root: string, repo_id: Uuid): Mirror | null;                                    // D7: no network; null if missing
  fetch(remote_url: string, refspecs: string[]): Promise<void>;
  revListNew(after: string, exclude_tips: string[]): Promise<string[]>;                      // oldest first
  revListBefore(rev: string, before: Date): Promise<string | null>;                           // D7: newest first-parent commit of `rev` committed before `before`
  firstParentChain(from: string, to: string): Promise<string[]>;
  commitInfo(sha: string): Promise<CommitInfo>;
  addedLines(sha: string, ignore: string[]): Promise<FileLines[]>;
  combinedAddedLines(sha: string, ignore: string[]): Promise<FileLines[]>;
  netAddedLines(base: string, head: string, ignore: string[]): Promise<FileLines[]>;
  blame(rev: string, path: string, lines: number[]): Promise<BlameLine[]>;
  fileContent(rev: string, path: string): Promise<Buffer | null>;                             // D7: `git show rev:path`; null if the path doesn't exist at rev (for SLOC)
  mergeBase(a: string, b: string): Promise<string>;
  isAncestor(a: string, b: string): Promise<boolean>;
  hasCommit(sha: string): Promise<boolean>;                                                   // D7
  resolve(rev: string): Promise<string | null>;                                               // D7: rev-parse --verify, null if missing
  worktreeClone(dest: string, origin_url: string): Promise<void>;
  git(args: string[]): Promise<string>;                                                       // D7: escape hatch, runs in the mirror
}
export function gitIn(dir: string, args: string[], timeout_ms: number): Promise<string>;      // D7: escape hatch, any dir
export const DEFAULT_REFSPECS: readonly string[];            // T23 needs it (see step 3)
export interface CommitInfo { sha: string; parents: string[]; author_name: string; author_email: string;
  committer_email: string; authored_at: Date; committed_at: Date; subject: string; trailers: [string, string][] }
export interface FileLines { path: string; lines: number[] }
export interface BlameLine { final_line: number; orig_commit: string; orig_line: number; orig_path: string }
export const EMPTY_TREE = "4b825dc642cb6eb9a060e54bf8d69288fbee4904";                          // D7
```
`FileLines.lines` is sorted ascending and unique. Results are sorted by `path`. `fileContent` returns `Buffer` (raw bytes); `git()` and `gitIn()` return UTF-8 stdout text.

## Interfaces you consume
- `ignoreMatcher` and the `IgnoreMatcher` type from `@gitai/compat` (T06; see Context).
- `git` ≥ 2.39 on `PATH`.
- `pino` for debug logging (see step 2).

## Steps
1. **Test fixture helper first**: write `src/test-support/repo.ts` with a `FixtureRepo` class (`init()`, `commit(files, message, opts?)` with optional author/committer dates, `branch(name)`, `merge(branch, strategy)`, `mv(a, b)`), creating repos in `fs.mkdtemp` directories with the real `git` CLI (`git init -b main`, fixed `user.name`/`user.email`, `GIT_AUTHOR_DATE`/`GIT_COMMITTER_DATE` env for dated commits) and removing them in `afterEach`. Exclude `src/test-support/` and `*.test.ts` from the package build in `tsconfig.json`. Then write the tests in "Tests to write" in `src/*.test.ts` and check they fail.
2. **Command runner** (private `run(dir, args, timeout_ms): Promise<Buffer>` in `src/runner.ts`): `execFile("git", ["-c","core.quotepath=off","-c","color.ui=never","-c","core.pager=cat","-c","credential.helper=", ...args], { cwd: dir, env, timeout: timeout_ms, killSignal: "SIGKILL", maxBuffer, encoding: "buffer" })`, then `child.stdin?.end()` (stdin is never used). `env` is built from scratch (never `process.env` wholesale): `PATH`, `HOME` (a private temp directory created once per process, for example `<os.tmpdir()>/gitai-gitops-home-<pid>`, created lazily and memoised), `GIT_TERMINAL_PROMPT=0`, `GIT_CONFIG_NOSYSTEM=1`, `LANG=C.UTF-8`, and from the current process when set: `SSL_CERT_FILE`, and the proxy variables `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` (and their lowercase forms), so mirror fetches go through the egress proxy that 09 §10 G38 puts app containers behind. Default timeout 120 000 ms; `fetch` 900 000; `blame` 300 000. A non-zero exit throws `GitError` `code="command"` with the redacted stderr and `status`; a killed-by-timeout run throws `code="timeout"`; a spawn failure throws `code="io"`; exceeding `maxBuffer` throws `code="io"` with a message naming the limit (see open questions for the default limit). **Redaction** (applied to `message`, `stderr`, `args` and logs): `x-access-token:[^@]+@` → `x-access-token:***@`, and any other `scheme://user:secret@` → `scheme://user:***@` (09 §5.5: credentials in URLs are redacted). Log the redacted command at debug level (`pino`, fields `args`, `cwd`, `duration_ms`; never a token).
3. **`openOrClone`**: path `<root>/<repo_id>.git`. If missing: take the per-mirror lock (step 4), `git init --bare <path>`, then in the mirror `git config gc.auto 256`, `git config core.logAllRefUpdates false`; then `fetch(remote_url, DEFAULT_REFSPECS)` where `DEFAULT_REFSPECS = ["+refs/heads/*:refs/heads/*", "+refs/tags/*:refs/tags/*", "+refs/pull/*/head:refs/pull/*/head"]`. If that first fetch fails, remove the new directory and rethrow, so a half-made mirror is never returned later as complete. If the path exists, just return it (callers fetch when they need to). Never run `git remote add` with the URL. **`open`**: return a `Mirror` if `<root>/<repo_id>.git` exists (a single `statSync`), else `null`.
4. **`fetch`**: `git fetch --prune --force --no-tags --no-write-fetch-head <url> <refspecs…>` inside the mirror. Take a per-mirror async lock (a module-level `Map<string, Promise<void>>` promise-chain mutex keyed by mirror path, entries removed when idle) so two fetches of the same mirror never run at once. Reads don't take the lock. `openOrClone` holds the same lock while it creates the mirror (the nested first fetch uses an internal unlocked variant).
5. **`revListNew(after, exclude_tips)`**: `git rev-list --reverse --topo-order <after> --not <tip1> <tip2> …` (no `--not` part if empty). Skip tips that don't exist in the mirror (`resolve` them first). Return SHAs oldest-first.
6. **`revListBefore(rev, before)`**: `git rev-list -1 --first-parent --before=<before.toISOString()> <rev>`; empty output → `null`.
7. **`firstParentChain(from, to)`**: `git rev-list --reverse --first-parent <from>..<to>`.
8. **`commitInfo(sha)`**: `git show -s --format=%H%x00%P%x00%an%x00%ae%x00%ce%x00%aI%x00%cI%x00%s%x00%(trailers:unfold=true,separator=%x1f) <sha>`. Split on `\0`; parents split on spaces (empty → `[]`); dates RFC 3339 parsed to `Date`; trailers split on `\x1f`, each `Key: Value` → `[key, value]` trimmed (keys case preserved; skip lines without `: `).
9. **Unified diff parser** (private, in `src/diff.ts`, used by steps 10 and 12; signature takes the text and an `IgnoreMatcher`): input from `git diff --no-color --no-ext-diff -U0 --find-renames --no-textconv --src-prefix=a/ --dst-prefix=b/ <a> <b> --`:
   - `diff --git` starts a file; take the new path from the `+++ b/<path>` line (`+++ /dev/null` → deleted file: skip). If the path is C-quoted (starts with `"`), unquote it (handle `\t`, `\n`, `\"`, `\\`, octal `\NNN` bytes, and decode the resulting bytes as UTF-8).
   - `Binary files … differ` → skip the file.
   - Skip files whose mode is a symlink (`120000`) or a submodule (`160000`), detected from the `new file mode`, `new mode` and `index … <mode>` header lines; also skip a file whose hunk body is `Subproject commit …`. (Symlinks add no lines, per the rules below.)
   - Hunk header `@@ -a[,b] +c[,d] @@`: `d` defaults to 1; `d == 0` → no added lines; else added lines are `c..=c+d-1`. With `-U0` every line in the hunk body starting with `+` is one of those lines, in order; use the header to number them and check the counts match (mismatch → `GitError` `code="parse"`). A content line that itself starts with `+++` is body content, not a header: track hunk state rather than matching prefixes blindly. Files with no trailing newline (`\ No newline at end of file` marker) and CRLF files count normally.
   - Drop files where `matcher.isIgnored(path)` is true. The matcher is built by the caller once per public call.
10. **`addedLines(sha, ignore)`**: build `ignoreMatcher(ignore)` once; parents from `commitInfo`. Root commit → diff `EMPTY_TREE` vs `sha`. Otherwise `parents[0]` vs `sha`. Works for merge commits too (diff vs first parent), but callers use `combinedAddedLines` for those.
11. **`combinedAddedLines(sha, ignore)`**: for a commit with ≥ 2 parents, run `git diff-tree --cc -U0 --no-color --no-commit-id -p <sha>` and parse the combined format (same parser module, one range per parent):
    - File header `diff --cc <path>`; hunk header `@@@ -a,b -c,d +e,f @@@` (one `-x,y` per parent; `N+1` `@` characters for N parents).
    - Each body line starts with N prefix characters (one per parent), each `' '`, `'+'` or `'-'`. A line with any `'-'` is not in the result. Otherwise it is result line number `e + k` (k counting result lines in this hunk from 0).
    - A result line is **new versus every parent** (conflict resolution / "evil merge") when all N prefix characters are `'+'`. Return only those lines.
    - A clean merge produces no `--cc` output → empty result. A non-merge commit → `GitError` `code="parse"` with message `parse error: not a merge commit`.
12. **`netAddedLines(base, head, ignore)`**: `mb = mergeBase(base, head)`; unified diff `mb` vs `head` (step 9). Line numbers are in `head`.
13. **`blame(rev, path, lines)`**: de-duplicate and sort `lines`; group into contiguous ranges; for each chunk of ≤ 100 ranges run `git blame -M -C --line-porcelain <-L a,b>… <rev> -- <path>`. Parse `--line-porcelain`: each line block starts with `<40-hex sha> <orig_line> <final_line>[ <count>]`, followed by `key value` lines including `filename <orig_path>`, and ends with a line starting with a TAB (the content). Emit `BlameLine { final_line, orig_commit, orig_line, orig_path }`. Sort by `final_line`. Lines asked for past the end of file → the `GitError` from git; surface it. Read stdout fully (bounded by the output limit); decode as UTF-8 (paths in `filename` may contain non-ASCII; `core.quotepath=off` keeps them raw).
14. **`fileContent(rev, path)`**: validate `rev` (step 16 rules); `git cat-file -e <rev>:<path>` exit non-zero → check that `rev` itself resolves: if it does not, throw the git error (a missing commit is not an empty file); otherwise `null`. Else `git show <rev>:<path>` raw bytes returned as `Buffer` (pass `path` after the colon only, never as an option).
15. **`mergeBase`**: `git merge-base <a> <b>` (trimmed). **`isAncestor`**: `git merge-base --is-ancestor <a> <b>`: exit 0 → true, 1 → false, other → error. **`hasCommit`**: `git cat-file -e <sha>^{commit}` exit 0 → true. **`resolve`**: `git rev-parse --verify --quiet <rev>^{commit}`, empty or exit 1 → `null`.
16. **`worktreeClone(dest, origin_url)`**: `git clone --quiet --no-checkout <mirror path> <dest>`; then in `dest`: `git remote set-url origin <origin_url>` (no token in it), `git fetch --quiet <mirror path> "+refs/pull/*/head:refs/remotes/origin/pr/*"` so PR heads are present, then `git checkout --quiet --detach origin/HEAD` if it exists, else leave detached. The clone's only remote is `origin` and points at the URL the caller passes (git-ai derives `repo_url` from `origin`, and REC-008 requires a remote named `origin`), while the objects came from the local mirror.
17. **Revision and path validation** (private `checkRev`): reject a revision that starts with `-` or contains whitespace with `GitError` `code="parse"` before it reaches git. (Looser than "40 hex only" on purpose: callers pass branch names and `HEAD`-style revisions. Safe because a leading `-` is refused, every path goes after `--`, and revisions from GitHub go through `resolve` first.)
18. Run all tests until they pass.

## Rules and edge cases
- Never pass user-controlled strings as git options: always put `--` before paths and validate SHAs/refs (`checkRev`, or `^[0-9a-f]{40}$`, or `rev-parse --verify`) before use. Refs from GitHub (for example branch names) go through `resolve` first. Never build a command string; every call is an argument array.
- Renames: `--find-renames` means a pure rename adds no lines (moves aren't new code). A rename with edits adds only the edited lines.
- Mode-only changes, submodule pointer changes (`Subproject commit`) and symlink changes add no lines.
- Files with CRLF: count lines normally; don't strip `\r`.
- Very large outputs (blame on a 100k-line file): read stdout fully (up to the output limit), but chunk `-L` ranges as specified.
- Never log tokens: redact in errors and logs. Credentials never reach `GitError.message`, `.stderr` or `.args` unredacted.
- No synchronous work over ~10 ms on the event loop (TS8): the parsers are linear and run on already-read buffers; spawning is async. `Mirror.open` is a single `statSync`.
- No non-null assertions, `any`, or `@ts-ignore` outside tests (09 §9 item 3); throw `GitError`, not `Error`, for expected failures.
- This is a library with no org or job context: it logs only the redacted command at debug level; callers add `org_id` and `job_id`. Only `fetch` and `openOrClone` have an idempotency requirement (a test covers `fetch`).

## Tests to write
Tests build real repos in temp directories with the `git` CLI (`FixtureRepo`) and use them as "remotes" via `file://` URLs. They need no network and no stores, so they are **unit-project** tests: `src/mirror.test.ts`, `src/diff.test.ts`, `src/blame.test.ts`, `src/runner.test.ts`, run with `pnpm --filter @gitai/gitops test`. Test case names and requirement IDs are unchanged from the Rust build.

| Test | Setup | Expected | Covers |
|---|---|---|---|
| `open_or_clone_and_fetch` | remote with `main` and a `refs/pull/1/head` ref | mirror has both refs; the mirror's `config` file contains no URL | REC-008 |
| `open_missing_returns_none` | empty root | `Mirror.open(root, id)` is `null`; after `openOrClone`, non-null | — |
| `fetch_redacts_token_in_errors` | fetch `https://x-access-token:SECRET@127.0.0.1:1/x.git` | error message and stderr contain `x-access-token:***@`, not `SECRET` | — |
| `rev_list_new_full_ancestry` | main A–B; branch C–D; true merge M (parents B, D) on main; tips excluded = [B] | `[C, D, M]` in topological order (C before D before M) | ATT-001 |
| `rev_list_new_dropped_by_force_push` | main A–B–C; force-push main to B | `revListNew(C, [B])` = `[C]`; `isAncestor(C, B)` = false | ATT-023 |
| `rev_list_before_date` | commits on main dated 2026-01-01, 2026-02-01, 2026-03-01 | `revListBefore(main, 2026-02-15)` = the 2026-02-01 commit; before 2025-12-01 = `null` | ATT-001 |
| `first_parent_chain_skips_side` | same as full ancestry | `firstParentChain(B, M)` = `[M]` | ATT-001 |
| `commit_info_trailers` | commit message with `Co-authored-by: Claude <noreply@anthropic.com>` | `trailers` equals `[["Co-authored-by","Claude <noreply@anthropic.com>"]]`; parents correct | — |
| `added_lines_basic` | file `a.txt` 5 lines; next commit inserts 2 lines after line 2 and changes line 5 | `a.txt: [3, 4, 7]` | ATT-015 |
| `added_lines_root_commit` | first commit with a 3-line file | `[1,2,3]` | ATT-015 |
| `added_lines_rename_no_change` | `git mv a.txt b.txt` | `[]` | ATT-015 |
| `added_lines_rename_with_edit` | rename + edit line 2 | `b.txt: [2]` | ATT-015 |
| `added_lines_ignores_lockfiles` | commit adds `Cargo.lock` and `src/x.rs` (uses T06's matcher) | only `src/x.rs` | ATT-015 |
| `added_lines_binary_skipped` | commit adds a PNG | `[]` | ATT-015 |
| `added_lines_space_and_unicode_path` | file `dir with space/ü.txt` | path returned exactly `dir with space/ü.txt` | ATT-015 |
| `combined_clean_merge_empty` | non-conflicting true merge | `[]` | ATT-015 |
| `combined_conflict_resolution` | both branches change line 3 differently; resolve with a new line `resolved` | `[3]` for that file | ATT-015 |
| `combined_rejects_non_merge` | regular commit | rejects with `GitError` `code="parse"` | ATT-015 |
| `net_added_lines_pr` | base main at B; PR branch from A adds lines; main also moved | only the PR's lines, numbered in head | FUN-002 |
| `blame_basic` | 3 commits each adding a line | each line attributed to its commit with correct `orig_line` | ATT-025, FUN-002 |
| `blame_detects_move` | commit X adds `f()` in `a.rs`; commit Y moves it to `b.rs` | blame of `b.rs` lines → `orig_commit = X`, `orig_path = a.rs` | ATT-025 |
| `blame_chunks_many_ranges` | ask for 250 non-contiguous lines | 250 results, sorted | ATT-025 |
| `file_content_present_and_missing` | commit with `a.txt` = `x\ny\n` | `fileContent(sha, "a.txt")` equals `Buffer.from("x\ny\n")`; `fileContent(sha, "nope.txt")` is `null` | ATT-015 |
| `is_ancestor_and_merge_base` | A–B, branch C | `isAncestor(A,B)=true`, `isAncestor(C,B)=false`, `mergeBase(B,C)=A` | ATT-023 |
| `worktree_clone_sets_origin` | mirror with PR ref | dest's `git remote` lists only `origin` = given URL; `refs/remotes/origin/pr/1` exists | REC-008 |
| `concurrent_fetch_serialized` | two fetches on one mirror at once (`Promise.all`) | both succeed (no `index.lock`/`shallow.lock` errors) | — |

Extras the Rust build added; keep them: `fetch_is_idempotent` (fetch twice, second changes nothing); a failed first fetch in `openOrClone` leaves no directory; `has_commit_and_resolve`; `file_content_missing_revision_is_error` (a nonexistent `rev` rejects instead of returning `null`); quoted-path unquoting; a content line starting with `+++` is not a header; CRLF and no-trailing-newline files; deleted files skipped; symlink and gitlink changes add nothing; `blame` edge cases (duplicate and unsorted input lines, past-EOF error); diff parser count mismatch rejects with `code="parse"`; `check_rev_rejects_option_like_revisions`; `redaction_covers_generic_url_credentials`; parser unit tests (`src/diff.test.ts`) run with a fake `IgnoreMatcher`, so they need no addon.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass: `pnpm --filter @gitai/gitops test` exits 0 locally and in CI's unit job (T01's workflow, `ubuntu-24.04`, git ≥ 2.39). Use no git option newer than 2.39, so the worker image (Debian bookworm, git 2.39) behaves the same.
- [ ] Public API matches 09 §5.5 plus the D7 items: `pnpm --filter @gitai/gitops exec tsc -b` exits 0 and `dist/index.d.ts` exports `Mirror` (with `open`, `revListBefore`, `fileContent`, `hasCommit`, `resolve`, `git`), `gitIn`, `EMPTY_TREE`, `DEFAULT_REFSPECS`, `GitError`, `CommitInfo`, `FileLines`, `BlameLine`.
- [ ] No code path stores a tokenized URL (`open_or_clone_and_fetch` checks the mirror config), and no code path builds a shell string (a lint or grep check: no `exec(`, no `shell: true`, no template-string command lines).
- [ ] The diff functions build the ignore matcher once per call with `ignoreMatcher` from `@gitai/compat` (no per-file rebuild).
- [ ] `task fmt` and `task lint` exit 0 (09 §9).
- [ ] Hand-off notes filled in (including the `@gitai/compat` dependency; T06 is merged before this task starts, so there are no `needs T06` skips); the PR description lists the Implements IDs, and its Evidence block is the real, unedited output of the commands above, run on a committed tree.

## Out of scope
- Deciding which commits are landed or AI (T24), which refs to fetch when (T23), running git-ai (T33).

## Hand-off notes (for the readers of T07's output)
- T23: call `Mirror.openOrClone` with a token URL from `GithubClient.cloneUrl`; afterwards `fetch(url, DEFAULT_REFSPECS)` with a fresh token each time (tokens expire after one hour). `openOrClone` runs `git init --bare`, so a new mirror's `HEAD` is `refs/heads/master`; for repos whose default branch is `main` it points at nothing. Use `resolve("refs/heads/<default>")` with the branch name GitHub reports, never `HEAD`.
- T24: `revListNew(after, landed_tips)` gives the newly landed commits (it skips tips missing from the mirror); use `combinedAddedLines` for commits with ≥ 2 parents and `addedLines` otherwise (`combinedAddedLines` rejects with `code="parse"` for fewer than 2 parents, so branch on `CommitInfo.parents.length`). Use `revListBefore(after_sha, now - github_backfill_days)` for the initial-scan boundary and `fileContent(sha, path)` for SLOC, instead of running `git` directly; `fileContent` returns `null` only when the revision exists and the path doesn't.
- T28 and T34: `blame` returns `orig_line` in the origin commit's numbering; that's the numbering `note_ranges` use. Pass a de-duplicated sorted list when you can; it also sorts and de-duplicates itself.
- T33: use `worktreeClone` for the sandbox clone; its single remote is `origin`, set to the URL you pass (git-ai uses it as `repo_url`; pass a token-free URL, G14). Because of the default-branch caveat above, `worktreeClone` finds no `origin/HEAD` for `main` repos and leaves the clone without a checkout: after cloning, run `git checkout --detach <sha>` in the clone (through `gitIn`) for the commit you need.
- T02: the worker image needs `git` 2.39 or newer on `PATH` and a writable temp directory (the runner makes `<tmpdir>/gitai-gitops-home-<pid>` as its private `HOME`).
- Integrator: mirror fetches use `--prune`, so a force-pushed branch is rewound in the mirror, but objects of dropped commits stay until `gc`; `revListNew(dropped, [new_tip])` and `isAncestor` rely on that (test `rev_list_new_dropped_by_force_push`). `gc.auto 256` is set on new mirrors, so check that the object-retention assumption holds on a long-lived mirror (I3 or I4). Not benchmarked: blame on a very large file and `diff` on a very large merge (03 §3.7 asks T24 to benchmark `landed_scan` and `pr_snapshot` against the largest repo).

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
Items 09 does not decide; each has a suggested default. Record the chosen answer in the hand-off.
1. **09 §5.5 omits the D7 additions.** §5.5 lists neither `open`, `revListBefore`, `fileContent`, `hasCommit`, `resolve`, `git`, `gitIn` nor `EMPTY_TREE`, while 09 §10 D7 says T07 adds them. This file includes them (camelCase per §5.0). The integrator should copy them into §5.5.
2. **`GitError.code` values.** 09 §5.5 says `code: string; stderr: string` without values, and the Rust enum had `Command`, `Parse`, `Io`, `Timeout`. Suggested default: `"command" | "parse" | "io" | "timeout"`, plus extra properties `args` and `status`.
3. **Output size limit.** "Bounded output" (09 §5.5) has no number. Suggested default: `maxBuffer` of 256 MiB for every call (blame and diff of very large files stay below it), overflow rejecting with `GitError` `code="io"`. `fileContent` (SLOC) uses the same limit.
4. **Logging.** A library with no logger injection. Suggested default: a package-local `pino` logger (`pino({ name: "gitops", level: process.env.LOG_LEVEL })`) used only for the debug command log, so callers' request or job fields are not carried; the alternative (an optional `log` parameter on `Mirror`) changes the 09 §5.5 signatures and needs the owner's decision.
5. **Dependency on `@gitai/compat`.** T07 depends only on T01 in the task card, but the diff filter needs `ignoreMatcher` (G54), a workspace dependency (not an npm package). If T01's skeleton `package.json` lacks it, add it (T07 owns that file) and note it; it is not a new third-party dependency (09 §10.8 TS7).
6. **Test placement.** 09 §8.1 describes integration tests as store-backed `test/*.int.test.ts`. T07's tests need only the git CLI and temp directories, so they are placed with the unit project (`src/*.test.ts`) and run in every `task test:unit`. If the owner wants them in the integration project, move them with their names unchanged.
7. **Proxy pass-through.** Passing `HTTPS_PROXY`, `HTTP_PROXY`, `NO_PROXY` to git deviates from "clear the environment" in the original steps; it was a deviation recorded in the Rust build (needed for G38 egress) and is kept.

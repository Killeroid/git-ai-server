// Owned by T33. The flow shared by `reconcile_merge` and `reconcile_sync`: run the stock pinned git-ai CLI headlessly
// in a sandbox (REC-007, D7, 09 section 10.8 TS2), wait for its daemon to upload the notes and confirm they arrived
// (REC-009). The CLI's rewrite logic is never re-implemented: only its printed result is read.
import { setTimeout as sleep } from "node:timers/promises";
import { GitAiRunner, type RunOutput, type RunSpec } from "@gitai/compat";
import { db, notes, type JobOutcome, type Stores, type Uuid } from "@gitai/core";
import type { Mirror } from "@gitai/gitops";
import type { JobCtx } from "../jobs/types.js";
import { parseCiResult, type CiResult } from "./outcome.js";
import { Sandbox, type SandboxCtx } from "./sandbox.js";

export * from "./sandbox.js";
export * from "./outcome.js";
export * from "./pending.js";

/** Implemented by `GitAiRunner` and by the tests' fake runner. */
export interface CiRunner {
  run(spec: RunSpec): Promise<RunOutput>;
}

/** A CLI run that failed (non-zero exit, timeout) or printed no known result. */
export class ReconcileError extends Error {
  constructor(
    message: string,
    /** True when running again may help (exit status or timeout); false for output the parser does not know. */
    readonly retryable: boolean,
    /** The last 2 KB of stderr, URL credentials removed. */
    readonly stderr_tail: string,
  ) {
    super(message);
    this.name = "ReconcileError";
  }
}

export interface ReconcileDeps {
  runner(ctx: JobCtx): CiRunner;
  /** The notes check after the upload (REC-009) polls every `verify_poll_ms` for at most `verify_timeout_ms`. */
  verify_poll_ms: number;
  verify_timeout_ms: number;
}

export const DEFAULT_DEPS: ReconcileDeps = {
  runner: (ctx) => new GitAiRunner({ bin: ctx.stores.config.gitai_bin }),
  verify_poll_ms: 3_000,
  verify_timeout_ms: 120_000,
};

/** The hard limit of one `git-ai ci` run (REC-008). */
export const CLI_TIMEOUT_MS = 600_000;
/** Both jobs: CLI, `await` and the notes check fit with room to spare, and stay below the runtime's 35 minutes. */
export const RECONCILE_JOB_TIMEOUT_MS = 1_800_000;
const STDERR_TAIL_BYTES = 2048;

/**
 * Credentials never reach a log or `last_error`: URL user info (a fork clone URL carries `x-access-token:<token>@`),
 * our API keys (`gai_` plus 40 base62, 09 section 10.8 TS21) and GitHub tokens (`ghs_`, `ghp_`, `gho_`, `ghu_`,
 * `ghr_`, `github_pat_`), wherever the CLI or git prints them.
 */
export function redactText(text: string): string {
  return text
    .replace(/([a-z][a-z0-9+.-]*:\/\/)[^\s/@]*@/gi, "$1***@")
    .replace(/(authorization:\s*(?:bearer|basic|token)\s+)\S+/gi, "$1***")
    .replace(/gai_[0-9A-Za-z_]{40,}/g, "gai_***")
    .replace(/gh[pousr]_[0-9A-Za-z_]{16,}/g, "gh*_***")
    .replace(/github_pat_[0-9A-Za-z_]{20,}/g, "github_pat_***");
}

/** The last 2 KB, redacted before it is cut so a token across the cut cannot leak in part. */
function tail(text: string): string {
  const bytes = Buffer.from(redactText(text), "utf8");
  return bytes.subarray(Math.max(0, bytes.length - STDERR_TAIL_BYTES)).toString("utf8");
}

/** What `runCi` needs from a job context (a `JobCtx` is one). */
export type RunCtx = Pick<JobCtx, "log"> & { stores: Pick<Stores, "config"> };

/**
 * Runs `git-ai <args>` in the sandbox clone (argument array, never a shell string) and returns its result. Throws
 * `ReconcileError` for a non-zero exit, a timeout or output without a known result.
 */
export async function runCi(
  ctx: RunCtx,
  runner: CiRunner,
  sandbox: Sandbox,
  args: string[],
): Promise<CiResult> {
  ctx.log.info({ bin: ctx.stores.config.gitai_bin, args: args.map(redactText) }, "git-ai ci invocation");
  const out = await runner.run(sandbox.spec(args, CLI_TIMEOUT_MS));
  // the CLI prints progress (SHAs, counts, decisions) and its result; never note content or credentials
  ctx.log.info(
    { status: out.status, timed_out: out.timed_out, stdout: tail(out.stdout), stderr: tail(out.stderr) },
    "git-ai ci finished",
  );
  if (out.timed_out) {
    throw new ReconcileError(
      `git-ai ci timed out after ${String(CLI_TIMEOUT_MS / 1000)} s`,
      true,
      tail(out.stderr),
    );
  }
  if (out.status !== 0) {
    throw new ReconcileError(`git-ai ci exited with status ${String(out.status)}`, true, tail(out.stderr));
  }
  const result = parseCiResult(out.stdout);
  if (result === null) {
    throw new ReconcileError("unrecognised ci output", false, tail(out.stderr));
  }
  return result;
}

/** A failed CLI run: retried after 5 minutes, failed on the fourth run with the stderr tail (REC-008, G28 item 5). */
export function failureOutcome(error: ReconcileError, attempt: number): JobOutcome {
  if (!error.retryable) {
    return { kind: "fail", reason: error.message };
  }
  if (attempt >= 3) {
    return { kind: "fail", reason: `${error.message}: ${error.stderr_tail}` };
  }
  return { kind: "retry", after_ms: 300_000, reason: error.message };
}

/** A commit the job needs is not in the mirror (or the sandbox clone) yet. */
export function commitMissing(attempt: number): JobOutcome {
  return attempt >= 5
    ? { kind: "fail", reason: "commit missing in mirror" }
    : { kind: "retry", after_ms: 60_000, reason: "commit missing in mirror" };
}

export interface PrRow {
  id: Uuid;
  repo_id: Uuid;
  number: number;
  state: string;
  base_ref: string;
  head_ref: string;
  head_sha: string | null;
  merge_commit_sha: string | null;
  head_repo_full_name: string | null;
  merged_at: Date | null;
  repo_full_name: string;
  url_normalized: string;
}

/** The PR and its repo, or null when the PR is not visible in `org`. */
export async function loadPr(ctx: JobCtx, org: Uuid, pr_id: Uuid): Promise<PrRow | null> {
  const row = await db.withOrg(ctx.stores, org, (tx) =>
    tx
      .selectFrom("pull_requests as pr")
      .innerJoin("repos", "repos.id", "pr.repo_id")
      .select([
        "pr.id",
        "pr.repo_id",
        "pr.number",
        "pr.state",
        "pr.base_ref",
        "pr.head_ref",
        "pr.head_sha",
        "pr.merge_commit_sha",
        "pr.head_repo_full_name",
        "pr.merged_at",
        "repos.full_name as repo_full_name",
        "repos.url_normalized",
      ])
      .where("pr.org_id", "=", org)
      .where("pr.id", "=", pr_id)
      .executeTakeFirst(),
  );
  return row ?? null;
}

export type MergeMethod = "merge" | "squash" | "rebase";

/**
 * The merge method from the merge commit's parents and the commits the merge created (09 section 10 D5, REC-016): 2+
 * parents is `merge`; the merge commit equal to the PR head is a fast-forward, recorded as `rebase` with no new
 * commits (G28 item 5); otherwise the commits new since `base_before` (oldest first): one is `squash`, more `rebase`.
 */
export async function detectMergeMethod(
  mirror: Mirror,
  merge_commit_sha: string,
  head_sha: string,
  base_before: string,
): Promise<{ method: MergeMethod; new_commits: string[]; brought_in: string[] }> {
  const info = await mirror.commitInfo(merge_commit_sha);
  const [first, second] = info.parents;
  if (first !== undefined && second !== undefined) {
    // the commits the merge brought in: what the PR landed when `pr_commits` is empty
    return { method: "merge", new_commits: [], brought_in: await mirror.revListNew(second, [first]) };
  }
  const created = await mirror.revListNew(merge_commit_sha, [base_before]);
  if (merge_commit_sha === head_sha) {
    return { method: "rebase", new_commits: [], brought_in: created };
  }
  return { method: created.length === 1 ? "squash" : "rebase", new_commits: created, brought_in: created };
}

/** Above this many commits between the merge's parent and the PR head the patch comparison is skipped (cost bound). */
const CHERRY_MARK_LIMIT = 500;

/**
 * The default-branch tip before the merge when the merge push was never recorded (a lost `push` delivery), read from
 * the graph where that is exact: a merge commit's first parent, and a squash commit's only parent. For a rebase merge
 * the parent is a rebased PR commit, and the tip before the rebased run cannot be told from the graph alone: null, and
 * the caller keeps its bounded wait for the push. The parent counts as a rebased PR commit when it keeps a PR commit's
 * author name, author date and subject (a rebase keeps them; this also holds when the patch changed because the base
 * moved near the hunks), or when git marks it patch-equivalent to a commit of the PR head (`rev-list --cherry-mark`,
 * under the gitops 120 s timeout, only for ranges of at most `CHERRY_MARK_LIMIT` commits; a larger range is treated
 * as a rebase, which only means waiting for the push).
 */
export async function baseFromGraph(
  mirror: Mirror,
  merge_commit_sha: string,
  head_sha: string,
  pr_commits: string[],
): Promise<string | null> {
  const { parents } = await mirror.commitInfo(merge_commit_sha);
  const [first] = parents;
  if (first === undefined || merge_commit_sha === head_sha) {
    return null;
  }
  if (parents.length >= 2) {
    return first;
  }
  const parent = await mirror.commitInfo(first);
  for (const sha of pr_commits) {
    if (!(await mirror.hasCommit(sha))) {
      continue;
    }
    const own = await mirror.commitInfo(sha);
    if (
      own.author_name === parent.author_name &&
      own.authored_at.getTime() === parent.authored_at.getTime() &&
      own.subject === parent.subject
    ) {
      return null;
    }
  }
  const range = Number((await mirror.git(["rev-list", "--count", `${first}...${head_sha}`])).trim());
  if (!Number.isFinite(range) || range > CHERRY_MARK_LIMIT) {
    return null;
  }
  const marked = await mirror.git(["rev-list", "--left-right", "--cherry-mark", `${first}...${head_sha}`]);
  return marked.split("\n").some((line) => line === `=${first}`) ? null : first;
}

/**
 * The new commits whose upload the job waits for: only those whose source commit has a note, since the CLI has nothing
 * to carry over from an untracked source (REC-006, D10). A squash needs one source note; a rebase pairs new and source
 * commits in order (the CLI's own rebase is one to one); when the counts differ, all are expected only if every source
 * has a note.
 */
export function expectedUploads(
  method: MergeMethod,
  sources: { has_note: boolean }[],
  new_commits: string[],
): string[] {
  if (method === "squash") {
    return sources.some((s) => s.has_note) ? new_commits : [];
  }
  if (sources.length === new_commits.length) {
    return new_commits.filter((_, i) => sources[i]?.has_note === true);
  }
  return sources.every((s) => s.has_note) ? new_commits : [];
}

export interface MergeArgs {
  merge_commit_sha: string;
  base_ref: string;
  head_ref: string;
  head_sha: string;
  base_sha: string;
  fork_clone_url: string | null;
}

/** `git-ai ci local merge ...` (upstream `ci_handlers.rs`); never `--skip-fetch-notes`, always `--skip-push`. */
export function mergeArgs(m: MergeArgs): string[] {
  return [
    "ci",
    "local",
    "merge",
    "--merge-commit-sha",
    m.merge_commit_sha,
    "--base-ref",
    m.base_ref,
    "--head-ref",
    m.head_ref,
    "--head-sha",
    m.head_sha,
    "--base-sha",
    m.base_sha,
    "--skip-push",
    ...(m.fork_clone_url === null ? [] : ["--fork-clone-url", m.fork_clone_url]),
  ];
}

export interface SyncArgs {
  previous_head_sha: string;
  head_sha: string;
  base_ref: string;
  base_sha: string;
}

/** `git-ai ci local sync ...`, always `--skip-push`. */
export function syncArgs(s: SyncArgs): string[] {
  return [
    "ci",
    "local",
    "sync",
    "--previous-head-sha",
    s.previous_head_sha,
    "--head-sha",
    s.head_sha,
    "--base-ref",
    s.base_ref,
    "--base-sha",
    s.base_sha,
    "--skip-push",
  ];
}

/** The PR is from a fork when its head repo differs from the base repo (REC-013). */
export function isFork(head_repo_full_name: string | null, repo_full_name: string): boolean {
  return head_repo_full_name !== null && head_repo_full_name.toLowerCase() !== repo_full_name.toLowerCase();
}

/**
 * Waits for the sandbox daemon to upload (`git-ai await`), then polls the server until every SHA of `shas` has a note
 * or the limit passes (a real-time wait for an external process, not the injected clock). Returns the SHAs still
 * without a note.
 */
export async function confirmUpload(
  ctx: JobCtx,
  deps: ReconcileDeps,
  runner: CiRunner,
  sandbox: Sandbox,
  org: Uuid,
  shas: string[],
): Promise<string[]> {
  await awaitDaemon(ctx, runner, sandbox);
  const start = performance.now();
  for (;;) {
    const missing = await db.withOrg(ctx.stores, org, async (tx) => {
      const out: string[] = [];
      for (const sha of shas) {
        if (!(await notes.hasNote(tx, org, sha))) {
          out.push(sha);
        }
      }
      return out;
    });
    if (missing.length === 0 || performance.now() - start >= deps.verify_timeout_ms) {
      return missing;
    }
    await sleep(deps.verify_poll_ms, undefined, { signal: ctx.signal });
  }
}

/**
 * `git-ai await --timeout 120`: lets the sandbox daemon upload what the CLI wrote. True when it finished in time with
 * status 0; otherwise the reason is logged at warn (stderr redacted) and false returned.
 */
export async function awaitDaemon(ctx: RunCtx, runner: CiRunner, sandbox: Sandbox): Promise<boolean> {
  const waited = await runner.run(sandbox.spec(["await", "--timeout", "120"], 150_000));
  const ok = waited.status === 0 && !waited.timed_out;
  const fields = { status: waited.status, timed_out: waited.timed_out, stderr: tail(waited.stderr) };
  if (ok) {
    ctx.log.info(fields, "git-ai await finished");
  } else {
    ctx.log.warn(fields, "git-ai await failed");
  }
  return ok;
}

/**
 * After `no_authorship_available` nothing is required, but the CLI may have rewritten some commits' notes (a rebase
 * with an untracked tip): the daemon must get to upload them. A failed `await` is retried after 2 minutes and fails
 * the job on the fourth run; null when the await succeeded.
 */
export async function flushAfterNoAuthorship(
  ctx: RunCtx & Pick<JobCtx, "attempt">,
  runner: CiRunner,
  sandbox: Sandbox,
): Promise<JobOutcome | null> {
  if (await awaitDaemon(ctx, runner, sandbox)) {
    return null;
  }
  return ctx.attempt >= 3
    ? { kind: "fail", reason: "git-ai await failed after no_authorship_available" }
    : { kind: "retry", after_ms: 120_000, reason: "git-ai await failed" };
}

/** Notes still missing after the check: retried after 2 minutes, failed (and alerted) on the fourth run (REC-009). */
export function uploadMissing(missing: string[], attempt: number): JobOutcome {
  return attempt >= 3
    ? { kind: "fail", reason: `notes not uploaded: ${missing.join(", ")}` }
    : { kind: "retry", after_ms: 120_000, reason: "notes not uploaded" };
}

/**
 * Runs `fn` in a fresh sandbox and always stops the sandbox daemon and removes the sandbox afterwards (kept only for a
 * failed job under `APP_ENV=test`). The daemon is started first: `git-ai ci` waits only 2 s for its sockets, which a
 * cold start in a fresh `HOME` can miss, while `git-ai daemon start` waits up to 5 s (upstream `commands/daemon.rs`).
 */
export async function inSandbox<T extends { outcome: JobOutcome }>(
  ctx: SandboxCtx,
  runner: CiRunner,
  mirror: Mirror,
  origin_url: string,
  fn: (sandbox: Sandbox) => Promise<T>,
): Promise<T> {
  const sandbox = await Sandbox.create(ctx, mirror, origin_url);
  let failed = true;
  try {
    const started = await runner.run(sandbox.spec(["daemon", "start"], 60_000));
    ctx.log.info(
      { status: started.status, timed_out: started.timed_out, stderr: tail(started.stderr) },
      "git-ai daemon start",
    );
    const result = await fn(sandbox);
    failed = result.outcome.kind === "fail";
    return result;
  } finally {
    await runner.run(sandbox.spec(["daemon", "shutdown"], 30_000)).catch((error: unknown) => {
      ctx.log.warn(
        { reason: error instanceof Error ? error.message : String(error) },
        "git-ai daemon shutdown failed",
      );
    });
    await sandbox.cleanup(failed);
  }
}

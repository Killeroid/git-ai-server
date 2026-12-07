#!/usr/bin/env node
// Owned by T32 (ATT-031, NFR-004). Standalone benchmark: runs the real git-heavy job code (`landed_scan`,
// `attribution_fact`, `snapshot` of `pr_snapshot`, `comment_attribution`) against a mirror of one repository with
// synthetic notes, under a temporary bench org that is deleted afterwards, and writes a p50/p95/max report.
// Run the compiled `dist/bin/gitai-bench.js` for a real measurement (tests/bench/run.sh), never tsx.
import { createHash, generateKeyPairSync } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { cpus, arch, platform, totalmem } from "node:os";
import { basename, dirname, resolve } from "node:path";
import { realpathSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { defaultIgnorePatterns } from "@gitai/compat";
import {
  AppError,
  ConfigError,
  connectStores,
  createLogger,
  db,
  loadConfig,
  newId,
  type Config,
  type JsonValue,
  type Stores,
  type Uuid,
} from "@gitai/core";
import { GitError, Mirror, type FetchOptions, type FileLines } from "@gitai/gitops";
import { sql } from "kysely";
import { z } from "zod";
import { GithubClient } from "../github/index.js";
import { handler as attributionFact } from "../jobs/attribution_fact.js";
import { handler as commentAttribution } from "../jobs/comment_attribution.js";
import { handler as landedScan } from "../jobs/landed_scan.js";
import { loadPullRequest, snapshot, type PullRequestRow } from "../jobs/pr_snapshot.js";
import type { JobCtx, JobHandler } from "../jobs/types.js";

// ---- constants -----------------------------------------------------------------------------------------------

export const OPS = ["landed_scan", "attribution_fact", "pr_snapshot", "comment_attribution"] as const;
export type OpName = (typeof OPS)[number];

/** p95 thresholds in seconds (task file): only `pr_snapshot` is a hard gate (06 M4, SPECS NFR-004). */
export const THRESHOLDS: Record<OpName, { seconds: number; hard: boolean; label: string }> = {
  landed_scan: { seconds: 60, hard: false, label: "one push of up to 100 commits" },
  attribution_fact: { seconds: 10, hard: false, label: "one commit" },
  pr_snapshot: { seconds: 300, hard: true, label: "one PR" },
  comment_attribution: { seconds: 15, hard: false, label: "one comment" },
};

const SESSIONS = 10;
const PUSH_SIZE = 100;
const FACT_SAMPLE = 200;
const SIX_MONTHS_MS = 183 * 86_400_000;
const MAX_PR_CANDIDATES = 300;
const MAX_LIST_PAGES = 20;
const ID_SPACE_START = 1e14;
const ID_SPACE_SIZE = 8e14;
const PUSH_REFSPECS = ["+refs/heads/*:refs/heads/*", "+refs/pull/*/head:refs/pull/*/head"];
const SNAPSHOT_LOG = "pr snapshot computed";
const FACT_CLASSES = ["tracked", "bot", "untracked"];
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;

// ---- arguments -----------------------------------------------------------------------------------------------

/** A bad command line: exit code 2. */
export class UsageError extends Error {}

export interface BenchOptions {
  repo_url: string;
  repo_id: Uuid;
  mirror_root: string;
  bench_org_id: Uuid;
  out: string;
  synthetic_note_ratio: number;
  prs: number;
  commits: number;
  comments: number;
  seed: number;
  offline: boolean;
  keep: boolean;
}

const uuidSchema = z.guid();
const optionsSchema = z.object({
  repo_url: z.string().min(1),
  repo_id: uuidSchema,
  mirror_root: z.string().min(1),
  bench_org_id: uuidSchema,
  out: z.string().min(1),
  synthetic_note_ratio: z.number().min(0).max(1),
  prs: z.number().int().positive(),
  commits: z.number().int().positive(),
  comments: z.number().int().positive(),
  seed: z.number().int().nonnegative(),
  offline: z.boolean(),
  keep: z.boolean(),
});

const REQUIRED_OPTIONS = ["repo-url", "repo-id", "mirror-root", "bench-org-id", "out"] as const;

function numeric(name: string, raw: string | undefined, fallback: number): number {
  if (raw === undefined) {
    return fallback;
  }
  const n = Number(raw);
  if (raw.trim() === "" || !Number.isFinite(n)) {
    throw new UsageError(`--${name} must be a number`);
  }
  return n;
}

/** The command line of `gitai-bench` (task file "Interfaces you provide"); throws `UsageError`. */
export function parseBenchArgs(argv: readonly string[]): BenchOptions {
  let values: Record<string, string | boolean | undefined>;
  try {
    values = parseArgs({
      args: [...argv],
      strict: true,
      allowPositionals: false,
      options: {
        "repo-url": { type: "string" },
        "repo-id": { type: "string" },
        "mirror-root": { type: "string" },
        "bench-org-id": { type: "string" },
        out: { type: "string" },
        "synthetic-note-ratio": { type: "string" },
        prs: { type: "string" },
        commits: { type: "string" },
        comments: { type: "string" },
        seed: { type: "string" },
        offline: { type: "boolean" },
        keep: { type: "boolean" },
      },
    }).values;
  } catch (e) {
    throw new UsageError(e instanceof Error ? e.message : "bad arguments");
  }
  const missing = REQUIRED_OPTIONS.filter((name) => typeof values[name] !== "string");
  if (missing.length > 0) {
    throw new UsageError(`missing required option(s): ${missing.map((m) => `--${m}`).join(", ")}`);
  }
  const text = (name: string): string => {
    const v = values[name];
    return typeof v === "string" ? v : "";
  };
  // an option that is present but empty is an error, never the default
  const given = (name: string): string | undefined => {
    const v = values[name];
    return typeof v === "string" ? v : undefined;
  };
  const raw = {
    repo_url: text("repo-url"),
    repo_id: text("repo-id"),
    mirror_root: text("mirror-root"),
    bench_org_id: text("bench-org-id"),
    out: text("out"),
    synthetic_note_ratio: numeric("synthetic-note-ratio", given("synthetic-note-ratio"), 0.3),
    prs: numeric("prs", given("prs"), 50),
    commits: numeric("commits", given("commits"), 1000),
    comments: numeric("comments", given("comments"), 200),
    seed: numeric("seed", given("seed"), 42),
    offline: values.offline === true,
    keep: values.keep === true,
  };
  const parsed = optionsSchema.safeParse(raw);
  if (!parsed.success) {
    const first = parsed.error.issues[0];
    throw new UsageError(`invalid ${first?.path.join(".") ?? "option"}: ${first?.message ?? "bad value"}`);
  }
  return parsed.data;
}

// ---- percentiles, verdicts, report ---------------------------------------------------------------------------

/** Nearest-rank percentile (`p` in 1..100) of `values` (any order). */
export function percentile(values: readonly number[], p: number): number {
  if (values.length === 0) {
    throw new RangeError("percentile of an empty list");
  }
  const sorted = [...values].sort((a, b) => a - b);
  const rank = Math.max(1, Math.ceil((p / 100) * sorted.length));
  return sorted[Math.min(rank, sorted.length) - 1] ?? 0;
}

export interface OpSummary {
  n: number;
  p50: number;
  p95: number;
  max: number;
}

export function summarize(values: readonly number[]): OpSummary | null {
  if (values.length === 0) {
    return null;
  }
  return {
    n: values.length,
    p50: percentile(values, 50),
    p95: percentile(values, 95),
    max: percentile(values, 100),
  };
}

export interface Verdict {
  result: "pass" | "fail" | "no data";
  hard: boolean;
}

export function verdict(op: OpName, summary: OpSummary | null): Verdict {
  const { seconds, hard } = THRESHOLDS[op];
  if (summary === null) {
    return { result: "no data", hard };
  }
  return { result: summary.p95 <= seconds ? "pass" : "fail", hard };
}

export interface SnapshotTiming {
  blame_ms: number;
  diff_ms: number;
  classify_ms: number;
}

const timingLine = z.object({
  msg: z.literal(SNAPSHOT_LOG),
  blame_ms: z.number(),
  diff_ms: z.number(),
  classify_ms: z.number(),
});

/** The timing fields of one pino line `snapshot` logs, or null for any other line. */
export function timingFromLogLine(line: string): SnapshotTiming | null {
  let raw: unknown;
  try {
    raw = JSON.parse(line);
  } catch {
    return null;
  }
  const parsed = timingLine.safeParse(raw);
  return parsed.success
    ? { blame_ms: parsed.data.blame_ms, diff_ms: parsed.data.diff_ms, classify_ms: parsed.data.classify_ms }
    : null;
}

export interface ReportInput {
  repo: string;
  generated_at: string;
  seed: number;
  stats: { commits: number; files: number; size_pack: string; window_commits: number; noted_commits: number };
  /** Durations in seconds per operation. */
  ops: Record<OpName, number[]>;
  /** Milliseconds per `pr_snapshot` call. */
  split: { blame_ms: number[]; diff_ms: number[]; classify_ms: number[] };
  machine: { nproc: number; memory_gib: number; disk: string; node: string; platform: string };
  fingerprint?: string;
  /** An offline run reads PRs from `refs/pull` and invents the comments: indicative only. */
  offline?: boolean;
  /** `--prs`: how many PRs the run asked for (the gate is only valid when that many were measured). */
  prs_requested?: number;
  /** First-parent commits in each measured `landed_scan` push. */
  push_sizes?: number[];
}

/** The banner of an offline report: such a report never satisfies the T32 definition of done. */
export const OFFLINE_BANNER =
  "STAND-IN, offline, not the largest repo, invented comments; does not satisfy the T32 DoD";

/** Fewest PRs that make the `pr_snapshot` p95 a gate result. */
export const MIN_GATE_PRS = 20;

/** The gate is valid with at least `MIN_GATE_PRS` PRs measured and every requested PR measured. */
export function gateValid(measured: number, requested: number): boolean {
  return measured >= MIN_GATE_PRS && measured >= requested;
}

const fixed = (n: number): string => n.toFixed(3);

function splitSection(split: ReportInput["split"]): string[] {
  const steps = (["blame_ms", "diff_ms", "classify_ms"] as const).map((name) => ({
    name,
    values: split[name],
    total: split[name].reduce((a, b) => a + b, 0),
  }));
  const all = steps.reduce((a, s) => a + s.total, 0);
  if (steps.every((s) => s.values.length === 0) || all <= 0) {
    return [
      "Inside `pr_snapshot`: split unavailable (no `blame_ms`, `diff_ms` or `classify_ms` line was logged).",
    ];
  }
  const lines = ["| step | p50 (s) | p95 (s) | max (s) | share of snapshot time |", "|---|---|---|---|---|"];
  for (const s of steps) {
    const sum = summarize(s.values.map((ms) => ms / 1000));
    lines.push(
      sum === null
        ? `| \`${s.name}\` | - | - | - | - |`
        : `| \`${s.name}\` | ${fixed(sum.p50)} | ${fixed(sum.p95)} | ${fixed(sum.max)} | ${String(Math.round((s.total / all) * 100))}% |`,
    );
  }
  const dominant = steps.reduce((a, b) => (b.total > a.total ? b : a));
  lines.push("", `Inside \`pr_snapshot\`, dominant step: ${dominant.name.replace("_ms", "")}.`);
  return lines;
}

export function renderReport(input: ReportInput): string {
  const rows = OPS.map((op) => {
    const t = THRESHOLDS[op];
    const s = summarize(input.ops[op]);
    const v = verdict(op, s);
    const threshold = `${String(t.seconds)}${t.hard ? " (hard gate)" : ""}`;
    const cells = s === null ? ["0", "-", "-", "-"] : [String(s.n), fixed(s.p50), fixed(s.p95), fixed(s.max)];
    return `| \`${op}\` (${t.label}) | ${cells.join(" | ")} | ${threshold} | ${v.result} |`;
  });
  const snap = summarize(input.ops.pr_snapshot);
  const requested = input.prs_requested ?? snap?.n ?? 0;
  const counted = `n = ${String(snap?.n ?? 0)} of ${String(requested)} requested`;
  const notValid = `; gate NOT VALID (needs at least ${String(MIN_GATE_PRS)} PRs and every requested PR)`;
  const gate =
    snap === null
      ? `pr_snapshot p95 is not measured (no pull request was snapshotted, ${counted}): NO DATA${notValid}`
      : `pr_snapshot p95 is ${fixed(snap.p95)} s against the ${String(THRESHOLDS.pr_snapshot.seconds)} s gate: ${snap.p95 <= THRESHOLDS.pr_snapshot.seconds ? "PASS" : "FAIL"} (${counted})${gateValid(snap.n, requested) ? "" : notValid}`;
  const pushes =
    input.push_sizes === undefined || input.push_sizes.length === 0
      ? []
      : [
          "",
          `landed_scan pushes measured: ${String(input.push_sizes.length)}, first-parent commits per push: ${input.push_sizes.join(", ")}.`,
        ];
  const m = input.machine;
  return [
    `# Benchmark: ${input.repo}`,
    "",
    ...(input.offline === true
      ? [
          `> ${OFFLINE_BANNER}`,
          "",
          "Mode: offline (pull requests from the mirror's `refs/pull`, review comments invented on random added lines).",
          "",
        ]
      : []),
    `Generated ${input.generated_at}, seed ${String(input.seed)} (ATT-031, NFR-004).`,
    "",
    "## Repository",
    "",
    "| commits (rev-list --count) | files (ls-tree) | pack size | commits benchmarked | commits with a synthetic note |",
    "|---|---|---|---|---|",
    `| ${String(input.stats.commits)} | ${String(input.stats.files)} | ${input.stats.size_pack} | ${String(input.stats.window_commits)} | ${String(input.stats.noted_commits)} |`,
    "",
    "## Operations (seconds)",
    "",
    "| operation | n | p50 | p95 | max | threshold (p95) | result |",
    "|---|---|---|---|---|---|---|",
    ...rows,
    "",
    gate,
    ...pushes,
    "",
    ...splitSection(input.split),
    "",
    "## Machine",
    "",
    "| nproc | memory (GiB) | disk | node | platform |",
    "|---|---|---|---|---|",
    `| ${String(m.nproc)} | ${String(m.memory_gib)} | ${m.disk} | ${m.node} | ${m.platform} |`,
    "",
    ...(input.fingerprint === undefined ? [] : [`dataset fingerprint: ${input.fingerprint}`, ""]),
  ].join("\n");
}

// ---- dataset plan --------------------------------------------------------------------------------------------

/** A small seeded generator (mulberry32): the same seed always gives the same sequence. */
export function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export interface PlannedRange {
  path: string;
  start: number;
  end: number;
  session: number;
}

export interface NotePlan {
  ranges: PlannedRange[];
}

/**
 * Contiguous AI ranges over 20 to 60% of a commit's added lines: one random window of the added lines (in file
 * order), split into runs of consecutive line numbers, each run assigned to one of the ten bench sessions. A range
 * never covers a line the commit did not add. Null when the commit added nothing.
 */
export function planNote(rng: () => number, files: readonly FileLines[]): NotePlan | null {
  const added = files.flatMap((f) => f.lines.map((line) => ({ path: f.path, line })));
  if (added.length === 0) {
    return null;
  }
  const target = Math.max(1, Math.round(added.length * (0.2 + 0.4 * rng())));
  const first = Math.floor(rng() * (added.length - target + 1));
  const ranges: PlannedRange[] = [];
  for (const item of added.slice(first, first + target)) {
    const last = ranges[ranges.length - 1];
    if (last?.path === item.path && last.end + 1 === item.line) {
      last.end = item.line;
    } else {
      ranges.push({
        path: item.path,
        start: item.line,
        end: item.line,
        session: Math.floor(rng() * SESSIONS),
      });
    }
  }
  return { ranges };
}

/** One generator per commit, so the plan of a commit does not depend on the order or concurrency of the others. */
function commitRng(seed: number, sha: string): () => number {
  return mulberry32((seed ^ Number.parseInt(sha.slice(0, 8), 16)) >>> 0);
}

// ---- GitHub (online mode) ------------------------------------------------------------------------------------

export interface BenchPull {
  number: number;
  title: string;
  additions: number;
  base_ref: string;
  base_sha: string | null;
  head_sha: string;
  state: "open" | "merged";
  merge_commit_sha: string | null;
  merged_at: string | null;
  opened_at: string;
}

export interface GithubDeps {
  fetch: typeof fetch;
  api_base: string;
  token: string;
  now: Date;
}

const listedPull = z.object({
  number: z.number().int(),
  merged_at: z.string().nullable(),
  updated_at: z.string().optional(),
});
const pullDetail = z.object({
  number: z.number().int(),
  title: z.string().default(""),
  additions: z.number().int().nonnegative(),
  merged_at: z.string().nullable(),
  merge_commit_sha: z.string().nullable().default(null),
  created_at: z.string(),
  head: z.object({ sha: z.string().min(1) }),
  base: z.object({ sha: z.string().min(1), ref: z.string().min(1) }),
});
const apiComment = z.object({
  id: z.number().int(),
  path: z.string().min(1),
  commit_id: z.string().min(1),
  line: z.number().int().nullable().default(null),
  original_line: z.number().int().nullable().default(null),
  original_commit_id: z.string().nullable().default(null),
  side: z.string().nullable().default(null),
  created_at: z.string(),
});
export type ApiComment = z.infer<typeof apiComment>;

async function getJson(deps: GithubDeps, path: string): Promise<unknown> {
  const res = await deps.fetch(`${deps.api_base.replace(/\/+$/, "")}${path}`, {
    headers: {
      authorization: `Bearer ${deps.token}`,
      accept: "application/vnd.github+json",
      "user-agent": "gitai-bench",
    },
  });
  if (!res.ok) {
    throw AppError.internal(`GitHub answered ${String(res.status)} for ${path.split("?")[0] ?? path}`);
  }
  return res.json();
}

/** The `prs` largest (by additions) pull requests merged in the last six months (task file step 2.4). */
export async function selectPullsOnline(
  deps: GithubDeps,
  owner: string,
  repo: string,
  prs: number,
): Promise<BenchPull[]> {
  const cutoff = deps.now.getTime() - SIX_MONTHS_MS;
  const candidates: { number: number; merged_at: string }[] = [];
  for (let page = 1; page <= MAX_LIST_PAGES; page++) {
    const body = z
      .array(listedPull)
      .parse(
        await getJson(
          deps,
          `/repos/${owner}/${repo}/pulls?state=closed&per_page=100&page=${String(page)}&sort=updated&direction=desc`,
        ),
      );
    for (const p of body) {
      if (p.merged_at !== null && Date.parse(p.merged_at) >= cutoff) {
        candidates.push({ number: p.number, merged_at: p.merged_at });
      }
    }
    const stale = body.every((p) => p.updated_at !== undefined && Date.parse(p.updated_at) < cutoff);
    if (body.length < 100 || stale) {
      break;
    }
  }
  const newest = candidates
    .sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at))
    .slice(0, MAX_PR_CANDIDATES);
  const detailed: BenchPull[] = await mapLimit(newest, 8, async (c) => {
    const d = pullDetail.parse(await getJson(deps, `/repos/${owner}/${repo}/pulls/${String(c.number)}`));
    return {
      number: d.number,
      title: d.title,
      additions: d.additions,
      base_ref: d.base.ref,
      base_sha: d.base.sha,
      head_sha: d.head.sha,
      state: "merged",
      merge_commit_sha: d.merge_commit_sha,
      merged_at: d.merged_at,
      opened_at: d.created_at,
    };
  });
  return detailed.sort((a, b) => b.additions - a.additions || b.number - a.number).slice(0, prs);
}

async function pullComments(
  deps: GithubDeps,
  owner: string,
  repo: string,
  number: number,
): Promise<ApiComment[]> {
  const all: ApiComment[] = [];
  for (let page = 1; page <= MAX_LIST_PAGES; page++) {
    const body = z
      .array(apiComment)
      .parse(
        await getJson(
          deps,
          `/repos/${owner}/${repo}/pulls/${String(number)}/comments?per_page=100&page=${String(page)}`,
        ),
      );
    all.push(...body);
    if (body.length < 100) {
      break;
    }
  }
  return all;
}

// ---- helpers -------------------------------------------------------------------------------------------------

async function mapLimit<T, R>(items: readonly T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out: R[] = new Array<R>(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const i = next++;
      const item = items[i];
      if (i >= items.length || item === undefined) {
        return;
      }
      out[i] = await fn(item);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

function slices<T>(items: readonly T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < items.length; i += size) {
    out.push(items.slice(i, i + size));
  }
  return out;
}

/** Seconds a call takes, by the monotonic clock (the wall clock is forbidden in logic, 09 section 9 item 3). */
async function timed<T>(fn: () => Promise<T>): Promise<{ seconds: number; value: T }> {
  const started = performance.now();
  const value = await fn();
  return { seconds: (performance.now() - started) / 1000, value };
}

/** A number in a private id range derived from the bench org, so bench ids never meet a real GitHub id. */
function idBase(org: Uuid): number {
  return ID_SPACE_START + (Number.parseInt(org.replaceAll("-", "").slice(0, 10), 16) % ID_SPACE_SIZE);
}

interface Io {
  out(text: string): void;
  err(text: string): void;
}

const processIo: Io = {
  out: (text) => {
    process.stdout.write(text);
  },
  err: (text) => {
    process.stderr.write(text);
  },
};

/** A pino logger that keeps the `snapshot` timing lines in memory (task step 3). */
function collectingLogger(): { log: Stores["log"]; timings: SnapshotTiming[] } {
  const timings: SnapshotTiming[] = [];
  let pending = "";
  const log = createLogger("gitai-bench", "info", {
    write(message: string): void {
      pending += message;
      for (let nl = pending.indexOf("\n"); nl >= 0; nl = pending.indexOf("\n")) {
        const timing = timingFromLogLine(pending.slice(0, nl));
        if (timing !== null) {
          timings.push(timing);
        }
        pending = pending.slice(nl + 1);
      }
    },
  });
  return { log, timings };
}

// ---- the run -------------------------------------------------------------------------------------------------

interface Target {
  /** What git fetches. */
  url: string;
  /** `GITHUB_GIT_URL_TEMPLATE` for the job code's own fetch. */
  template: string;
  fetchOptions: FetchOptions;
  full_name: string;
  owner_repo: { owner: string; repo: string } | null;
}

function targetOf(opts: BenchOptions, token: string | null): Target {
  if (!opts.repo_url.includes("://")) {
    const url = pathToFileURL(resolve(opts.repo_url)).href;
    return {
      url,
      template: url,
      fetchOptions: {},
      full_name: `local/${basename(resolve(opts.repo_url))}`,
      owner_repo: null,
    };
  }
  const u = new URL(opts.repo_url);
  const segments = u.pathname
    .replace(/\.git$/, "")
    .split("/")
    .filter((s) => s !== "");
  const repo = segments[segments.length - 1];
  const owner = segments[segments.length - 2];
  const owner_repo = owner !== undefined && repo !== undefined ? { owner, repo } : null;
  const full_name =
    owner_repo === null ? `bench/${opts.repo_id.slice(0, 8)}` : `${owner_repo.owner}/${owner_repo.repo}`;
  const http = u.protocol === "https:" || u.protocol === "http:";
  if (http && token !== null && u.username === "" && u.password === "") {
    return {
      url: opts.repo_url,
      template: `${u.protocol}//x-access-token:{token}@${u.host}${u.pathname}`,
      fetchOptions: { auth: { token } },
      full_name,
      owner_repo,
    };
  }
  return { url: opts.repo_url, template: opts.repo_url, fetchOptions: {}, full_name, owner_repo };
}

function numberOf(text: string): number {
  return Number(text.trim().split("\n")[0] ?? 0);
}

async function defaultBranchOf(mirror: Mirror, target: Target, github: GithubDeps | null): Promise<string> {
  if (github !== null && target.owner_repo !== null) {
    const body = z
      .object({ default_branch: z.string().min(1) })
      .parse(await getJson(github, `/repos/${target.owner_repo.owner}/${target.owner_repo.repo}`));
    return body.default_branch;
  }
  try {
    const out = await mirror.git(["ls-remote", "--symref", "--", target.url, "HEAD"]);
    const m = /^ref: refs\/heads\/(\S+)\s+HEAD$/m.exec(out);
    if (m?.[1] !== undefined) {
      return m[1];
    }
  } catch (e) {
    if (!(e instanceof GitError)) {
      throw e;
    }
  }
  for (const name of ["main", "master"]) {
    if ((await mirror.resolve(`refs/heads/${name}`)) !== null) {
      return name;
    }
  }
  throw AppError.internal("the repository has no default branch the benchmark can find");
}

interface Dataset {
  mirror: Mirror;
  default_branch: string;
  window: string[];
  tip: string;
  noted: number;
  pulls: { pr: PullRequestRow; base: string }[];
  comments: number[];
  stats: ReportInput["stats"];
  fingerprint: string;
  emails: string[];
  /** First-parent commits in each measured `landed_scan` push (the last one may be short). */
  push_sizes: number[];
}

interface Run {
  stores: Stores;
  bench: Stores;
  timings: SnapshotTiming[];
  opts: BenchOptions;
  org: Uuid;
  github: GithubClient;
  mirrors_root: string;
  progress(text: string): void;
}

function ctxFor(run: Run, kind: JobHandler["kind"], handler: JobHandler): JobCtx {
  const job_id = newId();
  return {
    stores: run.bench,
    job: { id: job_id, org_id: run.org, kind },
    attempt: 0,
    deadline_passed: false,
    github: run.github,
    mirrors_root: run.mirrors_root,
    log: run.bench.log.child({ org_id: run.org, job_id, kind, attempt: 0 }),
    signal: AbortSignal.timeout(handler.timeout_ms ?? 600_000),
  };
}

/** The mirror counts as fetched just now, so a job's freshness window never forces a network fetch (outside timing). */
async function markFetched(run: Run, repo_id: Uuid): Promise<void> {
  await db.withOrg(run.stores, run.org, (tx) =>
    tx
      .updateTable("repos")
      .set({ last_fetched_at: run.stores.clock.now() })
      .where("id", "=", repo_id)
      .execute(),
  );
}

/** Runs a handler like the runtime would and fails the benchmark unless it reports `done` (or a planned retry). */
async function runJob(
  run: Run,
  kind: JobHandler["kind"],
  handler: JobHandler,
  payload: JsonValue,
  allowPlanned: boolean,
): Promise<number> {
  const ctx = ctxFor(run, kind, handler);
  const { seconds, value } = await timed(() => handler.run(ctx, payload));
  if (value.kind === "done" || (value.kind === "retry" && allowPlanned && value.planned === true)) {
    return seconds;
  }
  throw AppError.internal(`${kind} did not finish: ${"reason" in value ? value.reason : value.kind}`);
}

async function prepare(run: Run, target: Target, token: string | null): Promise<Dataset> {
  const { opts, stores, org } = run;
  const github: GithubDeps | null =
    opts.offline || token === null
      ? null
      : { fetch, api_base: run.stores.config.github_api_url, token, now: stores.clock.now() };
  run.progress("mirroring the repository");
  const mirror = await Mirror.openOrClone(run.mirrors_root, opts.repo_id, target.url, target.fetchOptions);
  await mirror.git(["config", "gc.auto", "0"]);
  await mirror.git(["config", "fetch.prune", "true"]);
  await mirror.fetch(target.url, PUSH_REFSPECS, target.fetchOptions);
  const default_branch = await defaultBranchOf(mirror, target, github);
  const head_ref = `refs/heads/${default_branch}`;

  const chain = (await mirror.git(["rev-list", "--first-parent", "-n", String(opts.commits + 1), head_ref]))
    .split("\n")
    .filter((s) => s !== "");
  const tip = chain[chain.length - 1];
  if (chain.length < 2 || tip === undefined) {
    throw AppError.internal("the repository needs at least two commits on its default branch");
  }
  const window = chain.slice(0, -1).reverse();
  const stats = {
    commits: numberOf(await mirror.git(["rev-list", "--count", head_ref])),
    files: (await mirror.git(["ls-tree", "-r", "--name-only", head_ref])).split("\n").filter((s) => s !== "")
      .length,
    size_pack:
      /size-pack:\s*(.+)/.exec(await mirror.git(["count-objects", "-v", "-H"]))?.[1]?.trim() ?? "unknown",
    window_commits: window.length,
    noted_commits: 0,
  };

  // the author emails of the benchmarked commits: `landed_scan` may add `person_emails` rows for them (deleted at the end
  // when they are new, unlinked and `git` rows, see `cleanup`)
  const emailText = await mirror.git(["log", "--format=%ae", `${tip}..${head_ref}`]);
  const emails = [
    ...new Set(
      emailText
        .split("\n")
        .map((e) => e.trim().toLowerCase())
        .filter((e) => e !== ""),
    ),
  ];

  run.progress("creating the bench repository");
  const base = idBase(org);
  const installation_id = newId();
  const now = stores.clock.now();
  await db.withOrg(stores, org, async (tx) => {
    await tx
      .insertInto("git_installations")
      .values({
        id: installation_id,
        org_id: org,
        provider: "github",
        external_id: String(base),
        account_login: "bench",
      })
      .execute();
    await tx
      .insertInto("repos")
      .values({
        id: opts.repo_id,
        org_id: org,
        installation_id,
        provider: "github",
        external_id: `bench-${opts.repo_id}`,
        full_name: target.full_name,
        url_normalized: `bench.invalid/${opts.repo_id}`,
        url_key: `bench.invalid/${opts.repo_id}`,
        default_branch,
        mirror_path: mirror.path,
        last_fetched_at: now,
        landed_tip_sha: tip,
      })
      .execute();
  });

  run.progress(`planning synthetic notes for ${String(window.length)} commits`);
  const ignore = defaultIgnorePatterns();
  const plans = await mapLimit(window, 4, async (sha) => {
    const rng = commitRng(opts.seed, sha);
    if (rng() >= opts.synthetic_note_ratio) {
      return null;
    }
    return { sha, plan: planNote(rng, await mirror.addedLines(sha, ignore)) };
  });
  const noted = plans.flatMap((p) => (p?.plan == null ? [] : [{ sha: p.sha, plan: p.plan }]));
  stats.noted_commits = noted.length;
  await insertNotes(run, noted);

  run.progress("choosing pull requests and review comments");
  const rng = mulberry32(opts.seed);
  const chosen =
    github !== null && target.owner_repo !== null
      ? await selectPullsOnline(github, target.owner_repo.owner, target.owner_repo.repo, opts.prs)
      : await offlinePulls(mirror, default_branch, opts.prs);
  const pulls: Dataset["pulls"] = [];
  const pr_ids = new Map<number, Uuid>();
  await db.withOrg(stores, org, async (tx) => {
    for (const p of chosen) {
      const id = newId();
      pr_ids.set(p.number, id);
      await tx
        .insertInto("pull_requests")
        .values({
          id,
          org_id: org,
          repo_id: opts.repo_id,
          number: p.number,
          external_id: `bench-${String(p.number)}`,
          title: p.title,
          base_ref: p.base_ref,
          head_ref: `bench-pr-${String(p.number)}`,
          base_sha: p.base_sha,
          head_sha: p.head_sha,
          state: p.state,
          merge_commit_sha: p.merge_commit_sha,
          additions: p.additions,
          opened_at: p.opened_at,
          merged_at: p.merged_at,
        })
        .execute();
    }
  });
  const comment_ids: number[] = [];
  const comment_rows: {
    github_comment_id: string;
    pr_id: Uuid;
    path: string;
    commit_id: string;
    line: number;
    original_line: number;
    original_commit_id: string;
    side: string;
    github_created_at: string;
  }[] = [];
  const candidates: { pr: BenchPull; path: string; line: number; commit_id: string; created: string }[] = [];
  for (const p of chosen) {
    if (github !== null && target.owner_repo !== null) {
      for (const c of await pullComments(github, target.owner_repo.owner, target.owner_repo.repo, p.number)) {
        if (c.line !== null && (await mirror.hasCommit(c.commit_id))) {
          candidates.push({
            pr: p,
            path: c.path,
            line: c.line,
            commit_id: c.commit_id,
            created: c.created_at,
          });
        }
      }
    } else {
      const files = await mirror.netAddedLines(p.base_sha ?? p.head_sha, p.head_sha, ignore);
      const lines = files.flatMap((f) => f.lines.map((line) => ({ path: f.path, line })));
      for (let i = 0; i < Math.ceil(opts.comments / Math.max(1, chosen.length)) && lines.length > 0; i++) {
        const l = lines[Math.floor(rng() * lines.length)];
        if (l !== undefined) {
          candidates.push({ pr: p, path: l.path, line: l.line, commit_id: p.head_sha, created: p.opened_at });
        }
      }
    }
  }
  const picked = candidates
    .map((c) => ({ c, k: rng() }))
    .sort((a, b) => a.k - b.k)
    .slice(0, opts.comments)
    .map((x) => x.c)
    .sort((a, b) => a.pr.number - b.pr.number || a.path.localeCompare(b.path) || a.line - b.line);
  picked.forEach((c, i) => {
    const pr_id = pr_ids.get(c.pr.number);
    if (pr_id !== undefined) {
      comment_ids.push(base + i);
      comment_rows.push({
        github_comment_id: String(base + i),
        pr_id,
        path: c.path,
        commit_id: c.commit_id,
        line: c.line,
        original_line: c.line,
        original_commit_id: c.commit_id,
        side: "RIGHT",
        github_created_at: c.created,
      });
    }
  });
  await db.withOrg(stores, org, async (tx) => {
    for (const part of slices(comment_rows, 500)) {
      await tx
        .insertInto("pr_review_comments")
        .values(part.map((r) => ({ ...r, org_id: org })))
        .execute();
    }
  });
  for (const p of chosen) {
    const row = await loadPullRequest(stores, org, pr_ids.get(p.number) ?? newId());
    if (row !== undefined) {
      pulls.push({ pr: row, base: p.base_sha ?? p.head_sha });
    }
  }

  const fingerprint = createHash("sha256")
    .update(
      JSON.stringify({
        notes: noted.map((n) => [n.sha, n.plan.ranges.map((r) => [r.path, r.start, r.end, r.session])]),
        prs: chosen.map((p) => [p.number, p.head_sha, p.additions]),
        comments: picked.map((c) => [c.pr.number, c.path, c.line]),
      }),
    )
    .digest("hex");
  return {
    mirror,
    default_branch,
    window,
    tip,
    noted: noted.length,
    pulls,
    comments: comment_ids,
    stats,
    fingerprint,
    emails,
    push_sizes: slices(window, PUSH_SIZE).map((p) => p.length),
  };
}

async function offlinePulls(mirror: Mirror, default_branch: string, prs: number): Promise<BenchPull[]> {
  const refs = (await mirror.git(["for-each-ref", "--format=%(refname) %(objectname)", "refs/pull/"]))
    .split("\n")
    .flatMap((line) => {
      const m = /^refs\/pull\/(\d+)\/head ([0-9a-f]{40,64})$/.exec(line.trim());
      return m?.[1] === undefined || m[2] === undefined ? [] : [{ number: Number(m[1]), head: m[2] }];
    })
    .sort((a, b) => b.number - a.number)
    .slice(0, MAX_PR_CANDIDATES);
  const found: BenchPull[] = [];
  for (const { number, head } of refs) {
    try {
      const base = await mirror.mergeBase(`refs/heads/${default_branch}`, head);
      if (base === head) {
        continue; // already part of the default branch: no net diff
      }
      const additions = (await mirror.git(["diff", "--numstat", base, head]))
        .split("\n")
        .reduce((sum, line) => sum + (Number(line.split("\t")[0]) || 0), 0);
      if (additions > 0) {
        found.push({
          number,
          title: `bench pr ${String(number)}`,
          additions,
          base_ref: default_branch,
          base_sha: base,
          head_sha: head,
          state: "open",
          merge_commit_sha: null,
          merged_at: null,
          opened_at: (await mirror.commitInfo(head)).committed_at.toISOString(),
        });
      }
    } catch (e) {
      if (!(e instanceof GitError)) {
        throw e;
      }
    }
  }
  return found.sort((a, b) => b.additions - a.additions || b.number - a.number).slice(0, prs);
}

async function insertNotes(run: Run, noted: readonly { sha: string; plan: NotePlan }[]): Promise<void> {
  const content = "bench synthetic note";
  const content_sha256 = createHash("sha256").update(content).digest("hex");
  await db.withOrg(run.stores, run.org, async (tx) => {
    for (const part of slices(noted, 200)) {
      await tx
        .insertInto("notes")
        .values(
          part.map((n) => ({
            org_id: run.org,
            commit_sha: n.sha,
            current_version: 1,
            content,
            content_sha256,
            parse_status: "ok",
            schema_version: "authorship/3.0.0",
          })),
        )
        .execute();
      await tx
        .insertInto("note_sessions")
        .values(
          part.flatMap((n) =>
            [...new Set(n.plan.ranges.map((r) => r.session))].map((s) => ({
              org_id: run.org,
              commit_sha: n.sha,
              session_key: `s_bench${String(s).padStart(2, "0")}`,
              agent: "bench-agent",
              model: "bench-model",
            })),
          ),
        )
        .execute();
      const ranges = part.flatMap((n) =>
        n.plan.ranges.map((r) => ({
          org_id: run.org,
          commit_sha: n.sha,
          file_path: r.path,
          session_key: `s_bench${String(r.session).padStart(2, "0")}`,
          start_line: r.start,
          end_line: r.end,
        })),
      );
      for (const rangePart of slices(ranges, 1000)) {
        await tx.insertInto("note_ranges").values(rangePart).execute();
      }
    }
  });
}

async function measure(run: Run, data: Dataset): Promise<Record<OpName, number[]>> {
  const { opts, org } = run;
  const ops: Record<OpName, number[]> = {
    landed_scan: [],
    attribution_fact: [],
    pr_snapshot: [],
    comment_attribution: [],
  };
  const dropQueuedJobs = (): Promise<unknown> =>
    db.withOrg(run.stores, org, (tx) => sql`DELETE FROM jobs WHERE org_id = ${org}`.execute(tx));

  // landed_scan over the commits in pushes of 100 (the jobs it queues are dropped: attribution is measured below)
  for (let i = 0; i * PUSH_SIZE < data.window.length; i++) {
    const batch = data.window.slice(i * PUSH_SIZE, (i + 1) * PUSH_SIZE);
    const after = batch[batch.length - 1];
    if (after === undefined) {
      break;
    }
    const before = i === 0 ? data.tip : (data.window[i * PUSH_SIZE - 1] ?? data.tip);
    ops.landed_scan.push(
      await runJob(
        run,
        "landed_scan",
        landedScan,
        { repo_id: opts.repo_id, before_sha: before, after_sha: after, push_id: null },
        false,
      ),
    );
    await dropQueuedJobs();
    run.progress(`landed_scan ${String(i + 1)} of ${String(Math.ceil(data.window.length / PUSH_SIZE))}`);
  }

  // what the grace period would turn the commits without a note into (the sweep, T24)
  await db.withOrg(run.stores, org, (tx) =>
    tx
      .updateTable("repo_commits")
      .set({ tracking: "untracked" })
      .where("org_id", "=", org)
      .where("tracking", "=", "pending")
      .execute(),
  );

  const eligible = await db.withOrg(run.stores, org, (tx) =>
    tx
      .selectFrom("repo_commits")
      .select("commit_sha")
      .where("org_id", "=", org)
      .where("repo_id", "=", opts.repo_id)
      .where("landed", "=", true)
      .where("tracking", "in", FACT_CLASSES)
      .orderBy("commit_sha")
      .execute(),
  );
  const rng = mulberry32(opts.seed + 1);
  const sample = eligible
    .map((r) => ({ sha: r.commit_sha, k: rng() }))
    .sort((a, b) => a.k - b.k)
    .slice(0, FACT_SAMPLE);
  for (const { sha } of sample) {
    await markFetched(run, opts.repo_id);
    ops.attribution_fact.push(
      await runJob(
        run,
        "attribution_fact",
        attributionFact,
        { repo_id: opts.repo_id, commit_sha: sha },
        false,
      ),
    );
  }
  run.progress(`attribution_fact ${String(sample.length)} commits`);

  // one untimed warm-up snapshot, then every PR at its final head
  // (the smallest PR by additions: the warm-up must not be the slowest one; pulls are sorted largest first)
  const warm = data.pulls[data.pulls.length - 1]?.pr;
  if (warm?.head_sha != null) {
    await snapshot(run.bench, data.mirror, warm, warm.head_sha);
  }
  run.timings.length = 0;
  for (const { pr } of data.pulls) {
    const head = pr.head_sha;
    if (head === null) {
      continue;
    }
    const { seconds } = await timed(() => snapshot(run.bench, data.mirror, pr, head));
    ops.pr_snapshot.push(seconds);
  }
  run.progress(`pr_snapshot ${String(ops.pr_snapshot.length)} pull requests`);

  for (const comment_id of data.comments) {
    await markFetched(run, opts.repo_id);
    ops.comment_attribution.push(
      await runJob(run, "comment_attribution", commentAttribution, { comment_id }, true),
    );
  }
  run.progress(`comment_attribution ${String(data.comments.length)} comments`);
  return ops;
}

/** Deletes every row of the bench org, then the deployment-level rows this run created, then the org (task step 5). */
async function cleanup(
  stores: Stores,
  org: Uuid,
  author_emails: readonly string[],
  run_started: Date,
): Promise<void> {
  const tables = await db.withPlatform(stores, async (tx) => {
    const r = await sql<{ table_name: string }>`
      SELECT c.table_name FROM information_schema.columns c
      JOIN information_schema.tables t ON t.table_schema = c.table_schema AND t.table_name = c.table_name
      WHERE c.table_schema = 'public' AND c.column_name = 'org_id' AND t.table_type = 'BASE TABLE'
        AND c.table_name <> 'audit_log'`.execute(tx);
    return r.rows.map((x) => x.table_name).filter((name) => IDENTIFIER.test(name));
  });
  // foreign keys decide the order: retry what failed until a pass deletes nothing more
  let remaining = tables;
  for (let pass = 0; pass < 8 && remaining.length > 0; pass++) {
    const failed: string[] = [];
    for (const table of remaining) {
      try {
        await db.withOrg(stores, org, (tx) =>
          sql`DELETE FROM ${sql.id(table)} WHERE org_id = ${org}`.execute(tx),
        );
      } catch {
        failed.push(table);
      }
    }
    remaining = failed;
  }
  if (remaining.length > 0) {
    throw AppError.internal(`bench cleanup could not empty: ${remaining.join(", ")}`);
  }
  const chTables = await (
    await stores.ch.query({
      query: `SELECT c.table AS t FROM system.columns AS c INNER JOIN system.tables AS tb
        ON tb.database = c.database AND tb.name = c.table
        WHERE c.database = currentDatabase() AND c.name = 'org_id' AND tb.engine LIKE '%MergeTree'`,
      format: "JSONEachRow",
    })
  ).json<{ t: string }>();
  for (const { t } of chTables) {
    if (IDENTIFIER.test(t)) {
      await stores.ch.command({
        query: `ALTER TABLE ${t} DELETE WHERE org_id = {org:UUID} SETTINGS mutations_sync = 2`,
        query_params: { org },
      });
    }
  }
  await db.withPlatform(stores, async (tx) => {
    if (author_emails.length > 0) {
      // only what this run created: an author email, `git` source, unlinked, made after the run started
      await tx
        .deleteFrom("person_emails")
        .where("email", "in", [...author_emails])
        .where("source", "=", "git")
        .where("person_id", "is", null)
        .where("created_at", ">=", run_started)
        .execute();
    }
    await tx.deleteFrom("orgs").where("id", "=", org).execute();
  });
}

function machine(): ReportInput["machine"] {
  return {
    nproc: cpus().length,
    memory_gib: Math.round(totalmem() / 2 ** 30),
    disk: process.env.BENCH_DISK_TYPE ?? "unknown (set BENCH_DISK_TYPE)",
    node: process.version,
    platform: `${platform()} ${arch()} (${cpus()[0]?.model ?? "unknown cpu"})`,
  };
}

/** Exit status: 0 done and the hard gate passed, 1 a failure or the hard gate missed, 2 a bad command line or org id. */
export async function main(
  argv: readonly string[],
  env: Record<string, string | undefined>,
  io: Io = processIo,
): Promise<number> {
  let opts: BenchOptions;
  try {
    opts = parseBenchArgs(argv);
  } catch (e) {
    if (e instanceof UsageError) {
      io.err(`gitai-bench: ${e.message}\n`);
      return 2;
    }
    throw e;
  }
  if (env.APP_ENV === "prod") {
    io.err("gitai-bench: refusing to run with APP_ENV=prod (use a dev or test stack)\n");
    return 2;
  }
  const token =
    env.GITHUB_BENCH_TOKEN === undefined || env.GITHUB_BENCH_TOKEN === "" ? null : env.GITHUB_BENCH_TOKEN;
  if (!opts.offline && token === null) {
    io.err(
      "gitai-bench: online mode needs GITHUB_BENCH_TOKEN (a read-only token); pass --offline to read PRs from the mirror\n",
    );
    return 2;
  }
  let config: Config;
  try {
    config = loadConfig(env);
  } catch (e) {
    if (e instanceof ConfigError) {
      io.err(`gitai-bench: ${e.message}\n`);
      return 1;
    }
    throw e;
  }
  const refusal = "gitai-bench: bench org id must not be an existing org\n";
  if (opts.bench_org_id.toLowerCase() === config.default_org_id.toLowerCase()) {
    io.err(refusal);
    return 2;
  }
  let stores: Stores;
  try {
    stores = await connectStores(config);
  } catch (e) {
    io.err(`gitai-bench: ${e instanceof AppError ? e.message : "cannot connect to the stores"}\n`);
    return 1;
  }
  try {
    const existing = await db.withPlatform(stores, (tx) =>
      tx.selectFrom("orgs").select("id").where("id", "=", opts.bench_org_id).executeTakeFirst(),
    );
    if (existing !== undefined) {
      io.err(refusal);
      return 2;
    }
    // before the mirror is opened: never write into a repo or a mirror that is not this run's
    const repo = await db.withPlatform(stores, (tx) =>
      tx.selectFrom("repos").select("id").where("id", "=", opts.repo_id).executeTakeFirst(),
    );
    if (repo !== undefined) {
      io.err("gitai-bench: repo id must not be an existing repo\n");
      return 2;
    }
    if (!opts.keep && Mirror.open(resolve(opts.mirror_root), opts.repo_id) !== null) {
      io.err(
        "gitai-bench: a mirror for this repo id already exists in --mirror-root (pass --keep to reuse it)\n",
      );
      return 2;
    }
    return await runBench(stores, opts, token, io);
  } catch (e) {
    io.err(`gitai-bench: ${e instanceof Error ? e.message : "failed"}\n`);
    return 1;
  } finally {
    await stores.close();
  }
}

async function runBench(stores: Stores, opts: BenchOptions, token: string | null, io: Io): Promise<number> {
  const { log, timings } = collectingLogger();
  const bench: Stores = { ...stores, log };
  const target = targetOf(opts, token);
  const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const tokenReply: typeof fetch = () =>
    Promise.resolve(
      new Response(
        JSON.stringify({ token: token ?? "bench-offline-token", expires_at: "2099-01-01T00:00:00Z" }),
        {
          status: 201,
          headers: { "content-type": "application/json" },
        },
      ),
    );
  const run: Run = {
    stores,
    bench,
    timings,
    opts,
    org: opts.bench_org_id,
    github: new GithubClient({
      app_id: "1",
      private_key_pem: privateKey.export({ type: "pkcs1", format: "pem" }).toString(),
      api_base_url: "http://github.invalid",
      graphql_url: "http://github.invalid/graphql",
      git_url_template: target.template,
      fetch: tokenReply,
      clock: stores.clock,
    }),
    mirrors_root: resolve(opts.mirror_root),
    progress: (text) => {
      io.err(`gitai-bench: ${text}\n`);
    },
  };
  // The database clock: `person_emails` rows older than this are not ours (the app clock may be a test clock).
  const started = await db.withPlatform(stores, async (tx) => {
    const r = await sql<{ t: Date }>`SELECT clock_timestamp() AS t`.execute(tx);
    return r.rows[0]?.t ?? stores.clock.now();
  });
  await db.withPlatform(stores, (tx) =>
    tx
      .insertInto("orgs")
      .values({
        id: run.org,
        name: `Benchmark ${run.org.slice(0, 8)}`,
        // the random tail of the UUIDv7: its first 8 hex digits are one timestamp value for about 65 s, so two runs in
        // that time (a `--keep` run leaves its org) would collide on the unique slug
        slug: `bench-${run.org.slice(-12)}`,
        is_default: false,
        directory_source: "manual",
      })
      .execute(),
  );
  // from here on the org is ours and cleanup may delete its rows; a failed insert above never reaches it
  let emails: string[] = [];
  try {
    const data = await prepare(run, target, token);
    emails = data.emails;
    const ops = await measure(run, data);
    const md = renderReport({
      repo: target.full_name,
      generated_at: stores.clock.now().toISOString(),
      seed: opts.seed,
      stats: data.stats,
      ops,
      split: {
        blame_ms: timings.map((t) => t.blame_ms),
        diff_ms: timings.map((t) => t.diff_ms),
        classify_ms: timings.map((t) => t.classify_ms),
      },
      machine: machine(),
      fingerprint: data.fingerprint,
      offline: opts.offline,
      prs_requested: opts.prs,
      push_sizes: data.push_sizes,
    });
    await mkdir(dirname(resolve(opts.out)), { recursive: true });
    await writeFile(opts.out, md, "utf8");
    io.out(`${opts.out}\n`);
    if (verdict("pr_snapshot", summarize(ops.pr_snapshot)).result !== "pass") {
      return 1;
    }
    // too few PRs make a pass meaningless: an error online, only a printed warning in an offline indicative run
    return gateValid(ops.pr_snapshot.length, opts.prs) || opts.offline ? 0 : 1;
  } finally {
    if (!opts.keep) {
      await cleanup(stores, run.org, emails, started);
    }
  }
}

function startedAsEntry(): boolean {
  try {
    return process.argv[1] !== undefined && realpathSync(process.argv[1]) === import.meta.filename;
  } catch {
    return false;
  }
}

// Run only when started as the entry file, not when a test imports `main`.
if (startedAsEntry()) {
  process.exitCode = await main(process.argv.slice(2), process.env);
}

// T32 unit tests: ATT-031 and NFR-004 (the maths, the report and the dataset plan; no stores needed).
import { describe, expect, it } from "vitest";
import {
  OFFLINE_BANNER,
  UsageError,
  gateValid,
  mulberry32,
  parseBenchArgs,
  percentile,
  planNote,
  renderReport,
  selectPullsOnline,
  summarize,
  timingFromLogLine,
  verdict,
  type ReportInput,
} from "./gitai-bench.js";

const ORG = "01920000-0000-7000-8000-0000000000b1";
const REPO = "01920000-0000-7000-8000-0000000000b2";
const REQUIRED = [
  "--repo-url",
  "https://github.com/acme/big.git",
  "--repo-id",
  REPO,
  "--mirror-root",
  "/tmp/mirrors",
  "--bench-org-id",
  ORG,
  "--out",
  "tests/bench/results/2026-12-05-big.md",
];

describe("percentile_math (ATT-031, NFR-004)", () => {
  it("percentile_math: p95 of 1..100 is 95 and of [5] is 5", () => {
    const hundred = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(hundred, 95)).toBe(95);
    expect(percentile([5], 95)).toBe(5);
  });

  it("percentile_math: nearest rank, unsorted input, p50 and max", () => {
    expect(percentile([9, 1, 5, 3], 50)).toBe(3);
    expect(percentile([9, 1, 5, 3], 100)).toBe(9);
    expect(percentile([9, 1, 5, 3], 1)).toBe(1);
  });

  it("percentile_math: an empty list has no percentile", () => {
    expect(() => percentile([], 95)).toThrow(/empty/);
  });

  it("summarize gives n, p50, p95 and max, and null for no data", () => {
    expect(summarize([])).toBeNull();
    expect(summarize([4, 1, 3, 2])).toEqual({ n: 4, p50: 2, p95: 4, max: 4 });
  });
});

describe("thresholds (NFR-004)", () => {
  const s = (p95: number): ReturnType<typeof summarize> => ({ n: 3, p50: 1, p95, max: p95 });

  it("only the pr_snapshot threshold is a hard gate, at 300 seconds", () => {
    expect(verdict("pr_snapshot", s(300))).toEqual({ result: "pass", hard: true });
    expect(verdict("pr_snapshot", s(300.1))).toEqual({ result: "fail", hard: true });
    expect(verdict("attribution_fact", s(10.5))).toEqual({ result: "fail", hard: false });
    expect(verdict("landed_scan", s(60))).toEqual({ result: "pass", hard: false });
    expect(verdict("comment_attribution", s(15))).toEqual({ result: "pass", hard: false });
  });

  it("an operation with no samples is 'no data'", () => {
    expect(verdict("pr_snapshot", null)).toEqual({ result: "no data", hard: true });
  });
});

describe("dataset plan", () => {
  const files = [
    { path: "a.ts", lines: Array.from({ length: 50 }, (_, i) => i + 1) },
    { path: "b.ts", lines: [3, 4, 5, 9, 10, 20, 21, 22, 23, 24] },
  ];

  it("same_seed_same_dataset: one seed gives one plan", () => {
    const a = planNote(mulberry32(42), files);
    const b = planNote(mulberry32(42), files);
    const c = planNote(mulberry32(43), files);
    expect(a).toEqual(b);
    expect(a).not.toEqual(c);
  });

  it("note_plan_covers_20_to_60_percent of the added lines with whole contiguous ranges", () => {
    for (let seed = 1; seed <= 50; seed++) {
      const plan = planNote(mulberry32(seed), files);
      expect(plan).not.toBeNull();
      const added = new Map(files.map((f) => [f.path, new Set(f.lines)]));
      let covered = 0;
      for (const r of plan?.ranges ?? []) {
        expect(r.end).toBeGreaterThanOrEqual(r.start);
        expect(r.session).toBeGreaterThanOrEqual(0);
        expect(r.session).toBeLessThan(10);
        for (let l = r.start; l <= r.end; l++) {
          expect(added.get(r.path)?.has(l)).toBe(true); // a range never covers a line the commit did not add
          covered++;
        }
      }
      const share = covered / 60;
      expect(share).toBeGreaterThanOrEqual(0.2 - 1 / 60);
      expect(share).toBeLessThanOrEqual(0.6 + 1 / 60);
    }
  });

  it("a commit that added no lines gets no note plan", () => {
    expect(planNote(mulberry32(1), [])).toBeNull();
    expect(planNote(mulberry32(1), [{ path: "x", lines: [] }])).toBeNull();
  });
});

describe("arguments", () => {
  it("parse_args_defaults", () => {
    const o = parseBenchArgs(REQUIRED);
    expect(o).toMatchObject({
      repo_url: "https://github.com/acme/big.git",
      repo_id: REPO,
      bench_org_id: ORG,
      synthetic_note_ratio: 0.3,
      prs: 50,
      commits: 1000,
      comments: 200,
      seed: 42,
      offline: false,
      keep: false,
    });
  });

  it("parse_args_overrides", () => {
    const o = parseBenchArgs([
      ...REQUIRED,
      "--synthetic-note-ratio",
      "0.5",
      "--prs",
      "5",
      "--commits",
      "200",
      "--comments",
      "10",
      "--seed",
      "7",
      "--offline",
      "--keep",
    ]);
    expect(o).toMatchObject({
      synthetic_note_ratio: 0.5,
      prs: 5,
      commits: 200,
      comments: 10,
      seed: 7,
      offline: true,
      keep: true,
    });
  });

  it("parse_args_empty_value_is_a_usage_error_not_the_default", () => {
    for (const name of ["--prs", "--commits", "--comments", "--seed", "--synthetic-note-ratio"]) {
      expect(() => parseBenchArgs([...REQUIRED, name, ""])).toThrow(UsageError);
      expect(() => parseBenchArgs([...REQUIRED, name, "  "])).toThrow(UsageError);
    }
  });

  it("parse_args_rejects_bad_input", () => {
    expect(() => parseBenchArgs(["--repo-url", "x"])).toThrow(UsageError);
    expect(() => parseBenchArgs([...REQUIRED, "--prs", "0"])).toThrow(UsageError);
    expect(() => parseBenchArgs([...REQUIRED, "--synthetic-note-ratio", "2"])).toThrow(UsageError);
    expect(() => parseBenchArgs([...REQUIRED, "--nope"])).toThrow(UsageError);
    expect(() => parseBenchArgs(REQUIRED.map((a) => (a === ORG ? "not-a-uuid" : a)))).toThrow(UsageError);
  });
});

describe("report", () => {
  const input: ReportInput = {
    repo: "acme/big",
    generated_at: "2026-12-05T10:00:00.000Z",
    seed: 42,
    stats: { commits: 10_000, files: 4_000, size_pack: "1.20 GiB", window_commits: 1000, noted_commits: 300 },
    ops: {
      landed_scan: [1, 2, 3],
      attribution_fact: [0.5, 0.6],
      pr_snapshot: [10, 20, 400],
      comment_attribution: [1],
    },
    split: { blame_ms: [8000, 9000, 390_000], diff_ms: [100, 100, 100], classify_ms: [50, 60, 70] },
    machine: { nproc: 4, memory_gib: 16, disk: "ssd", node: "v22.0.0", platform: "linux x64" },
  };

  it("report_has_four_operation_rows with n, p50, p95, max, threshold and result", () => {
    const md = renderReport(input);
    for (const op of ["landed_scan", "attribution_fact", "pr_snapshot", "comment_attribution"]) {
      expect(md).toMatch(new RegExp(`^\\| \`${op}\``, "m"));
    }
    const row = md.split("\n").find((l) => l.startsWith("| `pr_snapshot`"));
    expect(row).toBe("| `pr_snapshot` (one PR) | 3 | 20.000 | 400.000 | 400.000 | 300 (hard gate) | fail |");
    expect(md).toContain("pr_snapshot p95 is 400.000 s against the 300 s gate: FAIL");
  });

  it("report_marks_an_offline_run_as_indicative", () => {
    const md = renderReport({ ...input, offline: true });
    expect(md).toContain(
      "> STAND-IN, offline, not the largest repo, invented comments; does not satisfy the T32 DoD",
    );
    expect(md).toMatch(/^Mode: offline/m);
    expect(OFFLINE_BANNER).toBe(
      "STAND-IN, offline, not the largest repo, invented comments; does not satisfy the T32 DoD",
    );
    expect(renderReport(input)).not.toMatch(/STAND-IN|Mode: offline/);
  });

  it("gate_validity: n against the requested PRs and the minimum of 20", () => {
    expect(gateValid(20, 20)).toBe(true);
    expect(gateValid(50, 50)).toBe(true);
    expect(gateValid(19, 19)).toBe(false);
    expect(gateValid(30, 50)).toBe(false);
    const few = renderReport({ ...input, prs_requested: 50 });
    expect(few).toContain("(n = 3 of 50 requested); gate NOT VALID");
    const many = renderReport({
      ...input,
      prs_requested: 20,
      ops: { ...input.ops, pr_snapshot: Array.from({ length: 20 }, () => 10) },
    });
    expect(many).toContain("gate: PASS (n = 20 of 20 requested)");
    expect(many).not.toContain("NOT VALID");
    expect(renderReport({ ...input, ops: { ...input.ops, pr_snapshot: [] } })).toMatch(
      /NO DATA; gate NOT VALID/,
    );
  });

  it("report_lists_the_push_sizes_and_labels_landed_scan_as_up_to_100", () => {
    const md = renderReport({ ...input, push_sizes: [100, 100, 49] });
    expect(md).toContain("landed_scan pushes measured: 3, first-parent commits per push: 100, 100, 49.");
    expect(md).toContain("`landed_scan` (one push of up to 100 commits)");
  });

  it("report_names_the_dominant_snapshot_step", () => {
    expect(renderReport(input)).toMatch(/dominant step: blame/);
  });

  it("report_without_timing_lines_says_unavailable", () => {
    const md = renderReport({ ...input, split: { blame_ms: [], diff_ms: [], classify_ms: [] } });
    expect(md).toMatch(/split unavailable/);
  });
});

describe("snapshot timing lines", () => {
  it("timing_line_parser_reads_blame_diff_classify", () => {
    const line = JSON.stringify({
      msg: "pr snapshot computed",
      blame_ms: 12,
      diff_ms: 3,
      classify_ms: 4,
      lines: 9,
    });
    expect(timingFromLogLine(line)).toEqual({ blame_ms: 12, diff_ms: 3, classify_ms: 4 });
    expect(timingFromLogLine(JSON.stringify({ msg: "other", blame_ms: 1 }))).toBeNull();
    expect(timingFromLogLine("not json")).toBeNull();
  });
});

describe("GitHub PR selection (online mode)", () => {
  const NOW = new Date("2026-12-05T00:00:00Z");
  const pulls = [
    { number: 1, merged_at: "2026-11-01T00:00:00Z" },
    { number: 2, merged_at: "2026-10-01T00:00:00Z" },
    { number: 3, merged_at: null },
    { number: 4, merged_at: "2025-01-01T00:00:00Z" },
    { number: 5, merged_at: "2026-09-01T00:00:00Z" },
  ];
  const detail = (n: number): Record<string, unknown> => ({
    number: n,
    title: `pr ${String(n)}`,
    merged_at: pulls.find((p) => p.number === n)?.merged_at ?? null,
    merge_commit_sha: "c".repeat(40),
    additions: n * 10,
    head: { sha: String(n).repeat(40).slice(0, 40), ref: `b${String(n)}` },
    base: { sha: "b".repeat(40), ref: "main" },
    created_at: "2026-08-01T00:00:00Z",
  });

  it("largest_merged_prs_of_the_last_six_months_by_additions", async () => {
    const seen: string[] = [];
    const fetchStub: typeof fetch = (input) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      seen.push(url.pathname + url.search);
      const body = url.pathname.endsWith("/pulls")
        ? url.searchParams.get("page") === "1"
          ? pulls
          : []
        : detail(Number(url.pathname.split("/").pop()));
      return Promise.resolve(
        new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } }),
      );
    };
    const got = await selectPullsOnline(
      { fetch: fetchStub, api_base: "https://api.example", token: "t0k3n", now: NOW },
      "acme",
      "big",
      2,
    );
    expect(got.map((p) => p.number)).toEqual([5, 2]); // 3 is not merged, 4 is older than six months, 1 is smallest of the rest
    expect(seen.some((p) => p.startsWith("/repos/acme/big/pulls?state=closed&per_page=100"))).toBe(true);
    expect(got[0]).toMatchObject({ additions: 50, base_ref: "main" });
  });

  it("the token goes in the Authorization header and never in a URL", async () => {
    const urls: string[] = [];
    const headers: string[] = [];
    const fetchStub: typeof fetch = (input, init) => {
      urls.push(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      headers.push(new Headers(init?.headers).get("authorization") ?? "");
      return Promise.resolve(new Response("[]", { status: 200 }));
    };
    await selectPullsOnline(
      { fetch: fetchStub, api_base: "https://api.example", token: "t0k3n", now: NOW },
      "acme",
      "big",
      1,
    );
    expect(urls.join(" ")).not.toContain("t0k3n");
    expect(headers[0]).toBe("Bearer t0k3n");
  });
});

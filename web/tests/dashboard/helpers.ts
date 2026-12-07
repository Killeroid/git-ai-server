// Shared mocks for the dashboard specs (T37). The api is mocked with `page.route`; `mockDashboard` answers every route the
// dashboard pages call, records the Cube queries, and lets a spec decide what Cube returns.
import { readFileSync } from "node:fs";
import path from "node:path";
import type { Page } from "@playwright/test";
import type { CubeQuery } from "../../src/lib/metrics";
import type { SessionInfo, Transcript } from "../../src/lib/types";
import { json, mockSession } from "../e2e/helpers";

export const TEAM_X = "0190d3f2-0000-7000-8000-0000000000b1";
export const TEAM_Y = "0190d3f2-0000-7000-8000-0000000000b2";
export const REPO_1 = "0190d3f2-0000-7000-8000-0000000000c1";
export const PR_1 = "0190d3f2-0000-7000-8000-0000000000d1";

export type CubeRow = Record<string, unknown>;
export type Opts = {
  session: SessionInfo;
  threshold?: number;
  /** The value of each measure in the single row Cube returns for a query that has no dimensions. */
  measures?: Record<string, number | string | null>;
  /** Overrides the answer for a query; undefined falls back to the default row. */
  cubeRows?: (q: CubeQuery) => CubeRow[] | undefined;
  me?: unknown;
  budgets?: unknown;
  /** Status and body of `GET /v1/sessions/{key}/transcript`. */
  transcript?: { status: number; body: unknown };
  /** The answers of `GET /v1/prs/{id}/attribution`, one per call; the last repeats. */
  attribution?: { status: number; body: unknown }[];
};

// eslint-disable-next-line @typescript-eslint/no-unnecessary-type-parameters -- the caller names the fixture's shape
export function fixture<T>(name: string): T {
  const text = readFileSync(path.join(__dirname, "../fixtures/dashboard", name), "utf8");
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- a fixture file the spec controls
  return JSON.parse(text) as T;
}

/** The measure values of deploy/cube/test/expected.json, by member (the seed of T35). */
export function expectedMeasures(): Record<string, number> {
  const text = readFileSync(path.join(__dirname, "../../../deploy/cube/test/expected.json"), "utf8");
  // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the file is the T35 contract
  const parsed = JSON.parse(text) as { values: { member: string; value: number }[] };
  return Object.fromEntries(parsed.values.map((v) => [v.member, v.value]));
}

export const ME = (over: Record<string, unknown> = {}): unknown => ({
  session: {},
  summary: {
    landed_ai_lines_30d: 120,
    ai_share_landed_30d: 0.4,
    coverage_30d: 0.9,
    sessions_30d: 7,
    api_equivalent_cost_30d: 3.25,
  },
  display: { low_coverage_threshold: 0.8 },
  ...over,
});

export async function mockDashboard(
  page: Page,
  opts: Opts,
): Promise<{ queries: CubeQuery[]; transcriptCalls: number }> {
  const seen = { queries: [] as CubeQuery[], transcriptCalls: 0 };
  await mockSession(page, opts.session);
  await page.route("**/v1/me", (route) =>
    json(route, 200, opts.me ?? ME({ display: { low_coverage_threshold: opts.threshold ?? 0.8 } })),
  );
  await page.route("**/v1/cube/load", async (route) => {
    const body: unknown = route.request().postDataJSON();
    // eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion -- the page sends `{ query }`
    const query = (body as { query: CubeQuery }).query;
    seen.queries.push(query);
    const custom = opts.cubeRows?.(query);
    if (custom !== undefined) {
      return json(route, 200, { data: custom });
    }
    if ((query.measures ?? []).length === 0) {
      return json(route, 200, { data: [] }); // a listing nobody described has no rows
    }
    const row: CubeRow = {};
    for (const m of query.measures ?? []) {
      row[m] = opts.measures?.[m] ?? null;
    }
    return json(route, 200, { data: [row] });
  });
  await page.route("**/v1/teams", (route) => json(route, 200, fixture("teams.json")));
  await page.route("**/v1/repos*", (route) => json(route, 200, fixture("repos.json")));
  await page.route("**/v1/budgets/status*", (route) =>
    json(route, 200, opts.budgets ?? { month: "2026-12", rows: [] }),
  );
  await page.route(/\/v1\/prs(\?.*)?$/, (route) => json(route, 200, fixture("prs.json")));
  await page.route(/\/v1\/prs\/[^/?]+$/, (route) => json(route, 200, fixture("pr-detail.json")));
  let call = 0;
  await page.route(/\/v1\/prs\/[^/?]+\/attribution$/, (route) => {
    const answers = opts.attribution ?? [{ status: 200, body: fixture("attribution.json") }];
    const answer = answers[Math.min(call, answers.length - 1)];
    call += 1;
    return json(route, answer?.status ?? 200, answer?.body ?? {});
  });
  await page.route(/\/v1\/sessions\/[^/]+\/transcript/, (route) => {
    seen.transcriptCalls += 1;
    const t = opts.transcript ?? { status: 200, body: fixture<Transcript>("transcript.json") };
    return json(route, t.status, t.body);
  });
  await page.route("**/v1/admin/people*", (route) =>
    json(route, 200, { items: [{ person_id: "P1", display_name: "Pat One", email: "p1@acme.test" }] }),
  );
  return seen;
}

/** True when the query filters `member` with `operator` and exactly `values`. */
export function hasFilter(q: CubeQuery, member: string, operator: string, values: string[]): boolean {
  return (q.filters ?? []).some(
    (f) =>
      f.member === member && f.operator === operator && JSON.stringify(f.values) === JSON.stringify(values),
  );
}

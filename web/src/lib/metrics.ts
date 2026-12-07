// Typed Cube query builders for the dashboards (T37), one function per metric group, over `/v1/cube/load` (T35, T39, T50).
// Every number a page shows is a measure that implements a 07 metric id; nothing is computed here beyond parsing and
// unit conversion. The `*Query` functions are pure so the tests can check what is asked of Cube.
//
// Cube privacy guards honoured here (T35, T35F1):
//  - a team page filters `Commits.scope_team_id` with operator `contains` and exactly one team id (not `equals`);
//  - a time dimension of the guarded set (`Funnel.week`, `CommitCost.merged_at`) is asked with a whole-day date range and a
//    granularity of year, and the range is clipped to one calendar year so one row comes back (see `clipToYear`);
//  - nothing names a hidden member (`row_key`, `first_team_row`, `has_cost`, `has_foundry`) and no query asks for a
//    finer grain than a day.
import { apiGet, apiSend } from "./api";

export type Scope = {
  teamId?: string;
  repoId?: string;
  repoUrl?: string;
  personId?: string;
  from: string;
  to: string;
};

type CubeFilter = { member: string; operator: "equals" | "contains"; values: string[] };
export type CubeQuery = {
  measures?: string[];
  dimensions?: string[];
  filters?: CubeFilter[];
  timeDimensions?: {
    dimension: string;
    dateRange?: string[];
    granularity?: "day" | "week" | "month" | "year";
  }[];
  order?: Record<string, "asc" | "desc">;
  limit?: number;
};
export type CubeRow = Record<string, unknown>;

// ---- wire shapes of the T36 routes (09 section 4.4 and T36's hand-off) -----------------------------------------------

export type RepoItem = {
  id: string;
  full_name: string;
  url: string;
  default_branch: string | null;
  archived: boolean;
  private: boolean;
  last_fetched_at: string | null;
};
export type TeamItem = {
  id: string;
  name: string;
  parent_team_id: string | null;
  member_count: number;
  effective_team_id: string;
  reported_as_parent: boolean;
};
/** `cost_usd`, `tokens`, `agents` and `models` are null for another person's PR (T36F1): unknown, never zero. */
export type PrListItem = {
  pr_id: string;
  repo_id: string;
  number: number;
  title: string;
  state: "open" | "closed" | "merged";
  merged_at: string | null;
  ai_share_landed: number | null;
  cost_usd: number | null;
  tokens: number | null;
  agents: string[] | null;
  models: string[] | null;
};
export type PrDetail = {
  id: string;
  repo_id: string;
  repo_full_name: string;
  number: number;
  title: string;
  state: "open" | "closed" | "merged";
  merge_method: "merge" | "squash" | "rebase" | null;
  draft: boolean;
  opened_at: string;
  merged_at: string | null;
  closed_at: string | null;
  additions: number;
  deletions: number;
  ai_share_landed: number | null;
  coverage: number | null;
  funnel: { peak_ai_lines: number; landed_ai_lines: number; rejected_ai_lines: number } | null;
  /** `session_key`, `agent` and `model` are null when the session's owner is not visible to the caller (T36F1, PRV1). */
  sessions: {
    session_key: string | null;
    agent: string | null;
    model: string | null;
    can_open_transcript: boolean;
  }[];
};
export type PrCost = {
  cost_usd: number;
  tokens: number;
  sessions: { session_key: string; agent: string; model: string; tokens: number; cost_usd: number }[];
};
export type PrAttributionResponse = {
  pr_id: string;
  repo_id: string;
  number: number;
  title: string;
  merge_method: "merge" | "squash" | "rebase" | null;
  state: "open" | "closed" | "merged";
  ai_share_landed: number | null;
  truncated?: boolean;
  /** Null when another person's cost is hidden (all or nothing per PR, T36F1). */
  cost: PrCost | null;
  files: {
    path: string;
    lines: {
      line: number;
      kind: "ai" | "human" | "untracked";
      session_key: string | null;
      agent: string | null;
      model: string | null;
    }[];
  }[];
};
export type MeResponse = {
  summary: {
    landed_ai_lines_30d: number;
    ai_share_landed_30d: number | null;
    coverage_30d: number | null;
    sessions_30d: number;
    api_equivalent_cost_30d: number;
  };
  display: { low_coverage_threshold: number };
};
export type BudgetStatus = {
  month: string;
  rows: {
    scope_kind: "org" | "team" | "person";
    scope_id: string | null;
    name: string;
    budget_usd: number;
    spent_usd: number;
    ratio: number;
    by_model: { model: string; spent_usd: number }[];
  }[];
};

// ---- definitions (07, one line per metric id used) -------------------------------------------------------------------

export const DEFINITIONS: Record<string, string> = {
  M01: "% AI (landed): AI lines divided by all lines, over landed commits that are tracked or bot-authored.",
  M02: "Landed AI lines: the sum of AI lines over landed tracked and bot commits.",
  M03: "Coverage (commits): tracked and bot landed commits divided by tracked, bot and untracked landed commits.",
  M05: "Agent-authored commit share: bot commits divided by tracked and bot landed commits.",
  M10: "Edit acceptance: accepted divided by accepted plus rejected edit decisions (Claude Code only).",
  M11: "Gross agent output (churn): lines added by agent checkpoints, including the agent rewriting its own output. Not a rejection measure.",
  M12: "Agent churn ratio: gross agent output divided by the AI lines committed by the same sessions.",
  M13: "Committed unedited: AI lines committed as written divided by AI lines committed, for commits that emitted a Committed event.",
  M14: "Review rejection: AI lines that left a PR before landing, over the peak AI lines of the PR, per session per PR.",
  M15: "Line survival at 7, 30 and 90 days: arrives in Phase 2.",
  M27: "Lead time to production: median of in-production time minus merge time; not configured without a production provider.",
  M30: "API-equivalent cost: what the usage would cost at API prices. It is not spend and is never added to seat cost or Foundry spend.",
  M31: "Seat cost: the monthly seat price times seat holders, allocated to teams by licence group membership.",
  M32: "Foundry spend: actual Azure Cost Management cost for Claude models on Foundry.",
  M33: "Cost per landed AI line: seat cost (developer-tool Foundry spend included) divided by landed AI lines, at team level.",
  M34: "Cost per commit: the API-equivalent session cost allocated to the commit.",
  M35: "Cost and tokens per PR: the sum of the allocated commit cost and tokens over the PR's commits (API-equivalent).",
  M36: "Average cost per merged PR: the API-equivalent cost of merged PRs divided by merged PRs.",
  M38: "Unlanded spend share: the cost of settled sessions with no AI lines in a landed commit, over the cost of all settled sessions.",
  M40: "Active AI users: people with at least one agent session in the week, divided by team size.",
  M44: "Spend against budget: the calendar-month API-equivalent cost of the scope against its monthly budget.",
};

// ---- date range ------------------------------------------------------------------------------------------------------

const DAY_MS = 86_400_000;
const WHOLE_DAY = /^(\d{4})-(\d{2})-(\d{2})$/;

export type Range = { from: string; to: string };

const isoDay = (ms: number): string => new Date(ms).toISOString().slice(0, 10);

function isWholeDay(text: string): boolean {
  const m = WHOLE_DAY.exec(text);
  return m !== null && isoDay(Date.parse(`${text}T00:00:00Z`)) === text;
}

/** The last 90 days up to and including today, in UTC. */
export function defaultRange(nowMs: number): Range {
  return { from: isoDay(nowMs - 89 * DAY_MS), to: isoDay(nowMs) };
}

/** A stored range (the only thing kept in localStorage), or null when it is not two whole days in order. */
export function parseRange(text: string | null): Range | null {
  if (text === null) {
    return null;
  }
  try {
    const value: unknown = JSON.parse(text);
    if (typeof value === "object" && value !== null) {
      const from: unknown = Reflect.get(value, "from");
      const to: unknown = Reflect.get(value, "to");
      if (
        typeof from === "string" &&
        typeof to === "string" &&
        isWholeDay(from) &&
        isWholeDay(to) &&
        from <= to
      ) {
        return { from, to };
      }
    }
  } catch {
    // not JSON: fall through
  }
  return null;
}

/** The part of the range inside the calendar year of `to`: a guarded time dimension grouped by year then gives one row. */
export function clipToYear(r: Range): [string, string] {
  const start = `${r.to.slice(0, 4)}-01-01`;
  return [r.from > start ? r.from : start, r.to];
}

// ---- query builders --------------------------------------------------------------------------------------------------

const eq = (member: string, value: string): CubeFilter => ({ member, operator: "equals", values: [value] });
const range = (s: Scope): string[] => [s.from, s.to];

function filters(parts: (CubeFilter | null)[]): CubeFilter[] {
  return parts.flatMap((p) => (p === null ? [] : [p]));
}

const orNull = (value: string | undefined, make: (v: string) => CubeFilter): CubeFilter | null =>
  value === undefined ? null : make(value);

/** Team, repo and person scope of the Commits cube (a team page includes its sub-teams, DSH-014). */
function commitsFilters(s: Scope): CubeFilter[] {
  return filters([
    orNull(s.teamId, (v) => ({ member: "Commits.scope_team_id", operator: "contains", values: [v] })),
    orNull(s.repoId, (v) => eq("Commits.repo_id", v)),
    orNull(s.personId, (v) => eq("Commits.author_person_id", v)),
  ]);
}

export function aiShareQuery(s: Scope): CubeQuery {
  return {
    measures: [
      "Commits.ai_share_landed",
      "Commits.coverage_commits",
      "Commits.pending_commits",
      "Commits.landed_ai_lines",
      "Commits.agent_commit_share",
    ],
    timeDimensions: [{ dimension: "Commits.landed_week", dateRange: range(s) }],
    filters: commitsFilters(s),
  };
}

export function trendQuery(s: Scope): CubeQuery {
  return {
    measures: ["Commits.landed_ai_lines", "Commits.ai_share_landed", "Commits.coverage_commits"],
    timeDimensions: [{ dimension: "Commits.landed_week", granularity: "week", dateRange: range(s) }],
    filters: commitsFilters(s),
    order: { "Commits.landed_week": "asc" },
  };
}

export function funnelQuery(s: Scope): CubeQuery {
  return {
    measures: [
      "Funnel.edit_acceptance",
      "Funnel.gross_agent_output",
      "Funnel.agent_churn_ratio",
      "Funnel.committed_unedited",
      "Funnel.committed_event_coverage",
    ],
    timeDimensions: [{ dimension: "Funnel.week", granularity: "year", dateRange: clipToYear(s) }],
    filters: filters([
      orNull(s.teamId, (v) => eq("Funnel.effective_team_id", v)),
      orNull(s.repoUrl, (v) => eq("Funnel.repo_url", v)),
    ]),
  };
}

export function reviewRejectionQuery(s: Scope): CubeQuery {
  return {
    measures: ["PullRequests.review_rejection"],
    timeDimensions: [{ dimension: "PullRequests.closed_week", dateRange: range(s) }],
    filters: filters([
      orNull(s.teamId, (v) => eq("PullRequests.effective_team_id", v)),
      orNull(s.repoId, (v) => eq("PullRequests.repo_id", v)),
    ]),
  };
}

export function activeUsersQuery(s: Scope): CubeQuery {
  return {
    measures: ["Sessions.active_ai_users_share"],
    timeDimensions: [{ dimension: "Sessions.week", dateRange: range(s) }],
    filters: filters([
      orNull(s.teamId, (v) => eq("Sessions.effective_team_id", v)),
      orNull(s.personId, (v) => eq("Sessions.person_id", v)),
    ]),
  };
}

export function costQuery(s: Scope, byToolAndModel: boolean): CubeQuery {
  return {
    measures: ["Cost.api_equivalent_cost"],
    ...(byToolAndModel ? { dimensions: ["Cost.tool", "Cost.model"] } : {}),
    timeDimensions: [{ dimension: "Cost.day", dateRange: range(s) }],
    filters: filters([
      orNull(s.teamId, (v) => eq("Cost.effective_team_id", v)),
      orNull(s.personId, (v) => eq("Cost.person_id", v)),
    ]),
    ...(byToolAndModel ? { order: { "Cost.api_equivalent_cost": "desc" as const } } : {}),
  };
}

export function spendQueries(s: Scope): { seat: CubeQuery; foundry: CubeQuery; perLine: CubeQuery } {
  const team = (cube: string): CubeFilter[] =>
    filters([orNull(s.teamId, (v) => eq(`${cube}.effective_team_id`, v))]);
  return {
    seat: {
      measures: ["SeatCost.cost"],
      dimensions: ["SeatCost.currency"],
      timeDimensions: [{ dimension: "SeatCost.month", dateRange: range(s) }],
      filters: team("SeatCost"),
    },
    foundry: {
      measures: ["Spend.foundry_cost"],
      dimensions: ["Spend.currency"],
      timeDimensions: [{ dimension: "Spend.month", dateRange: range(s) }],
      filters: team("Spend"),
    },
    perLine: {
      measures: ["Spend.cost_per_landed_ai_line"],
      dimensions: ["Spend.currency"],
      timeDimensions: [{ dimension: "Spend.month", dateRange: range(s) }],
      filters: team("Spend"),
    },
  };
}

export function leadTimeQuery(s: Scope): CubeQuery {
  return {
    measures: ["Delivery.lead_time_to_production_p50"],
    dimensions: ["Delivery.production_configured"],
    timeDimensions: [{ dimension: "Delivery.week", dateRange: range(s) }],
    filters: filters([
      orNull(s.teamId, (v) => eq("Delivery.effective_team_id", v)),
      orNull(s.repoId, (v) => eq("Delivery.repo_id", v)),
    ]),
  };
}

export function prCostQuery(s: Scope): CubeQuery {
  return {
    measures: ["CommitCost.avg_cost_per_merged_pr"],
    timeDimensions: [{ dimension: "CommitCost.merged_at", granularity: "year", dateRange: clipToYear(s) }],
    filters: filters([
      orNull(s.teamId, (v) => ({ member: "CommitCost.scope_team_id", operator: "contains", values: [v] })),
      orNull(s.repoId, (v) => eq("CommitCost.repo_id", v)),
    ]),
  };
}

export function unlandedQuery(s: Scope): CubeQuery {
  return {
    measures: ["SessionCost.unlanded_spend_share"],
    filters: filters([
      orNull(s.teamId, (v) => ({ member: "SessionCost.scope_team_id", operator: "contains", values: [v] })),
    ]),
  };
}

/** The people with landed commits in the scope: the options of the person filter (the api narrows it to who the caller may see). */
export function peopleQuery(s: Scope): CubeQuery {
  return {
    dimensions: ["Commits.author_person_id"],
    measures: ["Commits.landed_ai_lines"],
    timeDimensions: [{ dimension: "Commits.landed_week", dateRange: range(s) }],
    filters: commitsFilters(s).filter((f) => f.member !== "Commits.author_person_id"),
  };
}

export function repoShareQuery(s: Scope): CubeQuery {
  return {
    measures: ["Commits.ai_share_landed", "Commits.coverage_commits"],
    dimensions: ["Commits.repo_id"],
    timeDimensions: [{ dimension: "Commits.landed_week", dateRange: range(s) }],
  };
}

export function prRepoQuery(repoId?: string): CubeQuery {
  return {
    dimensions: ["PullRequests.pr_id", "PullRequests.merge_method", "PullRequests.ai_share_band"],
    filters: repoId === undefined ? [] : [eq("PullRequests.repo_id", repoId)],
  };
}

export function ownSessionsQuery(personId: string): CubeQuery {
  return {
    dimensions: [
      "public_v1_sessions.session_id",
      "public_v1_sessions.agent",
      "public_v1_sessions.repo_url",
      "public_v1_sessions.session_start_time",
    ],
    filters: [eq("public_v1_sessions.user_id", personId)],
    order: { "public_v1_sessions.session_start_time": "desc" },
    limit: 20,
  };
}

// ---- running a query -------------------------------------------------------------------------------------------------

export async function loadCube(query: CubeQuery): Promise<CubeRow[]> {
  const res = await apiSend<{ data?: CubeRow[] }>("POST", "/v1/cube/load", { query });
  return res.data ?? [];
}

/** A Cube value as a number: Cube sends numbers as strings, and null where a ratio has no data. */
export function num(row: CubeRow | undefined, member: string): number | null {
  const v = row?.[member];
  if (v === null || v === undefined || v === "") {
    return null;
  }
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
  return Number.isFinite(n) ? n : null;
}

const str = (row: CubeRow, member: string): string => {
  const v = row[member];
  return typeof v === "string" ? v : "";
};

// ---- metric groups ---------------------------------------------------------------------------------------------------

export async function aiShareLanded(s: Scope): Promise<{
  value: number | null;
  coverage: number | null;
  pending: number;
  landedAiLines: number | null;
  agentCommitShare: number | null;
}> {
  const [row] = await loadCube(aiShareQuery(s));
  return {
    value: num(row, "Commits.ai_share_landed"),
    coverage: num(row, "Commits.coverage_commits"),
    pending: num(row, "Commits.pending_commits") ?? 0,
    landedAiLines: num(row, "Commits.landed_ai_lines"),
    agentCommitShare: num(row, "Commits.agent_commit_share"),
  };
}

/** M02 by week with M01 and M03 of the week (T35 has no total-lines measure, so the chart shows AI lines and the % AI). */
export async function landedAiLinesByWeek(
  s: Scope,
): Promise<{ week: string; ai: number; share: number | null; coverage: number | null }[]> {
  const rows = await loadCube(trendQuery(s));
  return rows.map((r) => ({
    week: str(r, "Commits.landed_week.week") || str(r, "Commits.landed_week"),
    ai: num(r, "Commits.landed_ai_lines") ?? 0,
    share: num(r, "Commits.ai_share_landed"),
    coverage: num(r, "Commits.coverage_commits"),
  }));
}

export async function agentCommitShare(s: Scope): Promise<number | null> {
  return (await aiShareLanded(s)).agentCommitShare;
}

export async function activeAiUsers(s: Scope): Promise<number | null> {
  const [row] = await loadCube(activeUsersQuery(s));
  return num(row, "Sessions.active_ai_users_share");
}

export type FunnelResult = {
  editAcceptance: number | null;
  grossOutput: number | null;
  churnRatio: number | null;
  committedUnedited: number | null;
  committedEventCoverage: number | null;
  reviewRejection: number | null;
  /** The range the Funnel cube was asked for (clipped to one calendar year, T35F1). */
  funnelRange: [string, string];
};

export async function funnel(s: Scope): Promise<FunnelResult> {
  const [f, p] = await Promise.all([loadCube(funnelQuery(s)), loadCube(reviewRejectionQuery(s))]);
  const row = f.at(-1);
  const gross = num(row, "Funnel.gross_agent_output");
  return {
    editAcceptance: num(row, "Funnel.edit_acceptance"),
    grossOutput: gross === 0 ? null : gross, // a zero sum is "no checkpoints", not a measurement
    churnRatio: num(row, "Funnel.agent_churn_ratio"),
    committedUnedited: num(row, "Funnel.committed_unedited"),
    committedEventCoverage: num(row, "Funnel.committed_event_coverage"),
    reviewRejection: num(p[0], "PullRequests.review_rejection"),
    funnelRange: clipToYear(s),
  };
}

export async function apiEquivalentCost(
  s: Scope,
): Promise<{ byTool: { tool: string; model: string; cost: number }[]; total: number | null }> {
  const [rows, total] = await Promise.all([loadCube(costQuery(s, true)), loadCube(costQuery(s, false))]);
  return {
    byTool: rows.map((r) => ({
      tool: str(r, "Cost.tool"),
      model: str(r, "Cost.model"),
      cost: num(r, "Cost.api_equivalent_cost") ?? 0,
    })),
    total: num(total[0], "Cost.api_equivalent_cost"),
  };
}

export type Money = { currency: string; value: number };

function money(rows: CubeRow[], member: string, currency: string): Money[] {
  return rows.flatMap((r) => {
    const value = num(r, member);
    return value === null ? [] : [{ currency: str(r, currency) || "USD", value }];
  });
}

/**
 * M31 to M33 by currency (T39: show currencies separately). `seatPricesConfigured` is true when `SeatCost.cost` returns rows;
 * Foundry spend of 0, null or no row is "not connected". M33 is a team-level metric: it is read only with a team.
 */
export async function spend(s: Scope): Promise<{
  seatCost: Money[];
  foundry: Money[];
  costPerLandedAiLine: Money[];
  seatPricesConfigured: boolean;
}> {
  const q = spendQueries(s);
  const [seat, foundry, perLine] = await Promise.all([
    loadCube(q.seat),
    loadCube(q.foundry),
    s.teamId === undefined ? Promise.resolve([]) : loadCube(q.perLine),
  ]);
  return {
    seatCost: money(seat, "SeatCost.cost", "SeatCost.currency"),
    foundry: money(foundry, "Spend.foundry_cost", "Spend.currency").filter((m) => m.value !== 0),
    costPerLandedAiLine: money(perLine, "Spend.cost_per_landed_ai_line", "Spend.currency"),
    seatPricesConfigured: seat.length > 0,
  };
}

export async function leadTime(s: Scope): Promise<{ p50Hours: number | null; configured: boolean }> {
  const rows = await loadCube(leadTimeQuery(s));
  const configured = rows.some((r) => num(r, "Delivery.production_configured") === 1);
  const seconds = rows.flatMap((r) => {
    const v = num(r, "Delivery.lead_time_to_production_p50");
    return v === null ? [] : [v];
  });
  const first = seconds[0];
  return { p50Hours: configured && first !== undefined ? first / 3600 : null, configured };
}

export async function prCost(s: Scope): Promise<number | null> {
  const [row] = await loadCube(prCostQuery(s));
  return num(row, "CommitCost.avg_cost_per_merged_pr");
}

export async function unlandedSpendShare(s: Scope): Promise<number | null> {
  const [row] = await loadCube(unlandedQuery(s));
  return num(row, "SessionCost.unlanded_spend_share");
}

// ---- plain routes ----------------------------------------------------------------------------------------------------

export async function lowCoverageThreshold(): Promise<number> {
  const me = await apiGet<MeResponse>("/v1/me");
  return me.display.low_coverage_threshold;
}

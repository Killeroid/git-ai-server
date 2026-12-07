import type { Page, Request, Route } from "@playwright/test";
import { field, json } from "../e2e/helpers";

// The admin api of T40 mocked with page.route: one in-memory state per test, and a log of every request that changed it.

export const DEFAULTS: Record<string, unknown> = {
  per_person_views: false,
  min_team_size: 5,
  production_environments: ["production", "prod"],
  github_backfill_days: 540,
  prompt_exclusion_patterns: [],
  untracked_grace_hours: 24,
  late_note_reconcile_days: 30,
  seat_costs: [],
  low_coverage_threshold: 0.8,
  "retention_days.transcripts": null,
  "retention_days.review_bodies": null,
  "retention_days.raw_uploads": 35,
  "retention_days.quarantine": 90,
  personal_key_days: 90,
  leaver_processing_days: 30,
  pending_upload_hold_days: 7,
  pending_upload_quota_mb: 500,
  join_request_retry_days: 30,
  cost_allocation_days: 35,
  unlanded_settle_days: 14,
  "auth.email_code_enabled": true,
  "github.identity_pat_enabled": true,
};

export const ALICE = {
  person_id: "0190d3f2-0000-7000-8000-0000000000e1",
  display_name: "Alice Adams",
  email: "alice@acme.test",
};
export const TEAM_X = "0190d3f2-0000-7000-8000-0000000000f1";
export const TEAM_Y = "0190d3f2-0000-7000-8000-0000000000f2";
export const REPO_ALPHA = "0190d3f2-0000-7000-8000-0000000000d1";

export type Sent = {
  method: string;
  path: string;
  body: unknown;
  csrf: string | undefined;
  org: string | undefined;
};

export type ApiState = {
  settings: Record<string, unknown>;
  sources: Record<string, "org" | "deployment" | undefined>;
  locked: Set<string>;
  preview: { pattern: string; repos: { repo_id: string; full_name: string; via_alias: boolean }[] }[];
  queue: { emails: unknown[]; github: unknown[] };
  parents: Record<string, string | null>;
  /** what the transcript retention dry run counts */
  transcriptEvents: number;
  sent: Sent[];
};

export function newState(over: Partial<ApiState> = {}): ApiState {
  return {
    settings: { ...DEFAULTS },
    sources: {},
    locked: new Set(),
    preview: [],
    transcriptEvents: 1234,
    queue: {
      emails: [
        {
          email: "old@personal.example",
          source: "idp",
          first_seen_at: "2026-11-01T08:00:00.000Z",
          occurrences: 3,
        },
      ],
      github: [{ github_user_id: "4242", login: "octo-old", first_seen_at: "2026-11-02T08:00:00.000Z" }],
    },
    parents: {},
    sent: [],
    ...over,
  };
}

function record(state: ApiState, req: Request): Sent {
  const url = new URL(req.url());
  const sent: Sent = {
    method: req.method(),
    path: url.pathname + url.search,
    body: req.postData() === null ? undefined : req.postDataJSON(),
    csrf: req.headers()["x-requested-with"],
    org: req.headers()["x-gitai-org"],
  };
  state.sent.push(sent);
  return sent;
}

const settingItems = (state: ApiState) =>
  Object.keys(DEFAULTS).map((key) => ({
    key,
    value: state.settings[key],
    source: state.locked.has(key) ? "deployment" : (state.sources[key] ?? "builtin"),
    locked: state.locked.has(key),
  }));

const TEAMS = [
  { id: TEAM_X, name: "Platform", parent_team_id: null, member_count: 6 },
  { id: TEAM_Y, name: "Payments", parent_team_id: null, member_count: 5 },
];

/** Routes the api calls the admin pages make. Anything not listed answers 404 so a missing mock fails loudly. */
export async function mockAdminApi(page: Page, state: ApiState): Promise<void> {
  await page.route(/\/v1\/admin\/settings(\/[^?]*)?(\?.*)?$/, (route: Route) => {
    const req = route.request();
    const key = decodeURIComponent(
      new URL(req.url()).pathname.replace("/v1/admin/settings", "").replace(/^\//, ""),
    );
    if (key === "") {
      return json(route, 200, { items: settingItems(state) });
    }
    if (req.method() === "GET") {
      return json(route, 200, { key, value: state.settings[key], default: DEFAULTS[key] });
    }
    const sent = record(state, req);
    if (state.locked.has(key)) {
      return json(route, 409, {
        error: { code: "setting_locked", message: `${key} is set for the whole deployment` },
      });
    }
    if (req.method() === "DELETE") {
      state.settings[key] = DEFAULTS[key];
      state.sources[key] = undefined;
      return route.fulfill({ status: 204 });
    }
    state.settings[key] = field(sent.body, "value");
    state.sources[key] = "org";
    return json(route, 200, { key, value: state.settings[key], default: DEFAULTS[key] });
  });
  await page.route(/\/v1\/admin\/prompt-exclusion\/preview$/, (route) => {
    record(state, route.request());
    const asked = field(route.request().postDataJSON(), "patterns");
    const patterns = Array.isArray(asked) ? asked.filter((p): p is string => typeof p === "string") : [];
    return json(route, 200, {
      items: patterns.map(
        (pattern) => state.preview.find((p) => p.pattern === pattern) ?? { pattern, repos: [] },
      ),
    });
  });
  await page.route(/\/v1\/admin\/retention\/transcripts\/preview\?/, (route) => {
    const days = Number(new URL(route.request().url()).searchParams.get("days"));
    return json(route, 200, { days, cutoff: "2026-06-09T00:00:00.000Z", events: state.transcriptEvents });
  });
  await page.route(/\/v1\/admin\/identity-queue$/, (route) => json(route, 200, state.queue));
  await page.route(/\/v1\/admin\/identity-queue\/resolve$/, (route) => {
    record(state, route.request());
    return route.fulfill({ status: 204 });
  });
  await page.route(/\/v1\/admin\/people\?/, (route) => json(route, 200, { items: [ALICE] }));
  await page.route(/\/v1\/admin\/people\/[^/]+\/role$/, (route) => {
    const sent = record(state, route.request());
    const role = field(sent.body, "role");
    return json(route, 200, {
      person_id: ALICE.person_id,
      role: role ?? "member",
      role_source: role === null ? "entra" : "manual",
    });
  });
  await page.route(/\/v1\/admin\/agent-identities(\/[^/]+)?$/, (route) => {
    const req = route.request();
    if (req.method() === "GET") {
      return json(route, 200, {
        items: [
          {
            id: "a1",
            match_kind: "login",
            pattern: "claude[bot]",
            agent: "claude",
            source: "github",
            enabled: true,
            scope: "deployment",
          },
          {
            id: "a2",
            match_kind: "login",
            pattern: "dependabot[bot]",
            agent: "automation",
            source: "upstream",
            enabled: true,
            scope: "deployment",
          },
          {
            id: "a3",
            match_kind: "login",
            pattern: "old-bot[bot]",
            agent: "old-bot",
            source: "manual",
            enabled: false,
            scope: "deployment",
          },
        ],
      });
    }
    record(state, req);
    return req.method() === "POST"
      ? json(route, 201, { id: "a9" })
      : json(route, 200, { id: "a1", result: "disabled" });
  });
  await page.route(/\/v1\/admin\/teams$/, (route) =>
    json(route, 200, {
      items: TEAMS.map((t) => ({
        team_id: t.id,
        name: t.name,
        parent_team_id: state.parents[t.id] ?? t.parent_team_id,
        parent_source: state.parents[t.id] === undefined ? "entra" : "admin",
        source: t.id === TEAM_Y ? "manual" : "entra",
        member_count: t.member_count,
      })),
    }),
  );
  await page.route(/\/v1\/teams$/, (route) =>
    json(route, 200, {
      teams: TEAMS.map((t) => ({ ...t, parent_team_id: state.parents[t.id] ?? t.parent_team_id })),
    }),
  );
  await page.route(/\/v1\/admin\/teams\/[^/]+\/parent$/, (route) => {
    const sent = record(state, route.request());
    const team = new URL(route.request().url()).pathname.split("/")[4] ?? "";
    const parent = field(sent.body, "parent_team_id");
    state.parents[team] = typeof parent === "string" ? parent : null;
    return json(route, 200, { team_id: team, parent_team_id: state.parents[team], parent_source: "admin" });
  });
  await page.route(/\/v1\/admin\/teams\/[^/]+\/managers(\/[^/]+)?$/, (route) => {
    const req = route.request();
    if (req.method() === "GET") {
      return json(route, 200, {
        items: [
          { person_id: "p-entra", display_name: "Erin Entra", source: "entra" },
          { person_id: ALICE.person_id, display_name: ALICE.display_name, source: "manual" },
        ],
      });
    }
    record(state, req);
    return req.method() === "POST"
      ? json(route, 201, { team_id: TEAM_X, person_id: ALICE.person_id, source: "manual" })
      : route.fulfill({ status: 204 });
  });
  await page.route(/\/v1\/admin\/repo-aliases(\/[^/?]+)?$/, (route) => {
    const req = route.request();
    if (req.method() === "GET") {
      return json(route, 200, {
        items: [
          {
            url_key: "https://github.com/someone/alpha-fork",
            repo_id: REPO_ALPHA,
            repo_full_name: "acme/alpha",
            source: "manual",
          },
          {
            url_key: "https://github.com/old/alpha",
            repo_id: REPO_ALPHA,
            repo_full_name: "acme/alpha",
            source: "redirect",
          },
        ],
      });
    }
    record(state, req);
    return req.method() === "POST"
      ? json(route, 201, {
          url_key: "x",
          repo_id: REPO_ALPHA,
          repo_full_name: "acme/alpha",
          source: "manual",
        })
      : route.fulfill({ status: 204 });
  });
  await page.route(/\/v1\/repos$/, (route) =>
    json(route, 200, { repos: [{ id: REPO_ALPHA, full_name: "acme/alpha" }] }),
  );
  await page.route(/\/v1\/admin\/production-config$/, (route) => {
    const req = route.request();
    if (req.method() === "GET") {
      return json(route, 200, {
        default: { provider: "github_deployments", params: {} },
        repos: [
          {
            repo_id: REPO_ALPHA,
            repo_full_name: "acme/alpha",
            provider: "release_tag",
            params: { tag_pattern: "v*" },
          },
        ],
      });
    }
    const sent = record(state, req);
    return json(route, 200, sent.body);
  });
  await page.route(/\/v1\/admin\/audit-log\?/, (route) => {
    record(state, route.request());
    const url = new URL(route.request().url());
    const cursor = url.searchParams.get("cursor");
    return json(route, 200, {
      items: [
        {
          at: cursor === null ? "2026-12-05T10:00:00.123456Z" : "2026-12-04T09:00:00.000000Z",
          actor_person_id: ALICE.person_id,
          actor_name: cursor === null ? "Alice Adams" : "Bob Builder",
          action: cursor === null ? "settings.min_team_size" : "team.parent_set",
          target: cursor === null ? "min_team_size" : TEAM_Y,
          details: { old: 5, new: 3 },
        },
      ],
      next_cursor: cursor === null ? "c1" : null,
    });
  });
  await page.route(/\/v1\/coverage\?/, (route) => {
    const scope = new URL(route.request().url()).searchParams.get("scope");
    const row = (id: string, name: string, tracked: number, untracked: number) => ({
      scope,
      id,
      name,
      tracked,
      bot: 0,
      untracked,
      pending: 0,
      coverage: tracked + untracked === 0 ? 0 : tracked / (tracked + untracked),
    });
    return json(route, 200, [
      row(`${scope ?? "x"}-1`, `${scope ?? "x"} Alpha`, 9, 1),
      row(`${scope ?? "x"}-2`, `${scope ?? "x"} Quiet`, 0, 0),
      row(`${scope ?? "x"}-3`, `${scope ?? "x"} Low`, 1, 3),
    ]);
  });
  await page.route(/\/v1\/clients\?/, (route) => {
    const groupBy = new URL(route.request().url()).searchParams.get("group_by");
    return json(route, 200, {
      group_by: groupBy,
      rows:
        groupBy === "os"
          ? [
              {
                key: "macos",
                label: "macOS",
                installs: 7,
                active_7d: 5,
                stale: 1,
                notes_stale: 0,
                versions: [],
              },
              {
                key: "linux",
                label: "Linux",
                installs: 3,
                active_7d: 2,
                stale: 0,
                notes_stale: 1,
                versions: [],
              },
            ]
          : [
              {
                key: "1.7.7",
                label: "1.7.7",
                installs: 10,
                active_7d: 7,
                stale: 1,
                notes_stale: 1,
                versions: [],
              },
            ],
    });
  });
  await page.route(/\/v1\/teams\?|\/v1\/budgets\/status|\/v1\/admin\/budgets$/, (route) => {
    const url = route.request().url();
    if (url.includes("/v1/budgets/status")) {
      return json(route, 200, { month: "2026-12", rows: [] });
    }
    return json(route, 200, url.includes("/v1/admin/budgets") ? { budgets: [] } : { teams: TEAMS });
  });
}

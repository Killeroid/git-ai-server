import { expect, test } from "@playwright/test";
import { field, json, mockSession, sessionOf } from "../e2e/helpers";
import { ALICE, mockAdminApi, newState, REPO_ALPHA, TEAM_X, TEAM_Y } from "./helpers";

// ADM-016 (every admin page renders for an admin and is closed to a member), ADM-013 (coverage and clients), and the
// actions on each page (ADM-002 to ADM-007, ADM-009, ADM-010, ADM-012, ADM-014, IDN-040, IDN-041). The api is mocked.

const PAGES: { path: string; heading: string }[] = [
  { path: "", heading: "Admin" },
  { path: "settings", heading: "Settings" },
  { path: "identity", heading: "Identity queue" },
  { path: "agents", heading: "Agents and bots" },
  { path: "teams", heading: "Teams and roles" },
  { path: "repos", heading: "Repos" },
  { path: "otel", heading: "OTel sources" },
  { path: "audit", heading: "Audit log" },
  { path: "coverage", heading: "Coverage and clients" },
];

const SOURCES = [
  {
    service_name: "codex-cli",
    status: "pending",
    first_seen_at: "2026-11-20T08:00:00.000Z",
    onboarded_at: null,
    replayed_at: null,
    allow_list: {},
    person_attribute: null,
    cost_source: null,
  },
];

test.describe("admin pages", () => {
  // ADM-016
  for (const { path, heading } of PAGES) {
    test(`an admin sees ${heading}`, async ({ page }) => {
      await mockSession(page, sessionOf("admin", { platform_roles: ["operator"] }));
      await mockAdminApi(page, newState());
      await page.route(/\/v1\/platform\/otel-sources$/, (route) => json(route, 200, { items: SOURCES }));
      await page.goto(`/o/acme/admin/${path}`);
      await expect(page.getByRole("heading", { name: heading, exact: true, level: 1 })).toBeVisible();
      await expect(page.getByText("You need administrator access")).toHaveCount(0);
    });

    test(`a member is told to ask an administrator on ${heading}`, async ({ page }) => {
      await mockSession(page, sessionOf("member"));
      await mockAdminApi(page, newState());
      await page.goto(`/o/acme/admin/${path}`);
      await expect(page.getByText("You need administrator access")).toBeVisible();
      await expect(page.getByRole("heading", { name: heading, exact: true, level: 1 })).toHaveCount(0);
    });
  }

  // ADM-016: the home shows the two settings that matter most and links every section
  test("the home shows per_person_views and min_team_size and links each section", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, newState());
    await page.goto("/o/acme/admin");
    await expect(page.getByText("Per-person views for managers: off")).toBeVisible();
    await expect(page.getByText("Minimum team size: 5")).toBeVisible();
    for (const { path } of PAGES.slice(1)) {
      await expect(page.locator(`a[href="/o/acme/admin/${path}"]`)).toBeVisible();
    }
  });

  // ADM-013, ADM-016
  test("the coverage page shows the scopes, the OS groups, the versions and no data", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, newState());
    await page.goto("/o/acme/admin/coverage");
    await expect(page.getByRole("row", { name: /org Alpha/ })).toContainText("90.0%");
    await expect(page.getByRole("row", { name: /org Quiet/ })).toContainText("No data");
    await expect(page.getByRole("row", { name: /org Low/ })).toContainText("25.0% (low)");
    await expect(page.getByRole("row", { name: /team Alpha/ })).toBeVisible();
    await expect(page.getByText("counted in each of them")).toBeVisible();
    await expect(page.getByRole("row", { name: /repo Alpha/ })).toBeVisible();
    await expect(page.getByRole("row", { name: /macOS/ })).toContainText("7");
    await expect(page.getByRole("row", { name: /Linux/ })).toBeVisible();
    await expect(page.getByRole("row", { name: /1\.7\.7/ })).toBeVisible();
  });

  // ADM-010 AC2, PRV-017: preview shows the matches, a pattern with none warns and asks before saving
  test("prompt exclusion: preview, via fork alias, and confirmation for a pattern that matches nothing", async ({
    page,
  }) => {
    const state = newState({
      preview: [
        {
          pattern: "*/acme/secret*",
          repos: [{ repo_id: "r1", full_name: "acme/secret-x", via_alias: false }],
        },
        { pattern: "*/bob/*", repos: [{ repo_id: "r2", full_name: "acme/other", via_alias: true }] },
      ],
    });
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/settings");
    const card = page.getByRole("region", { name: "Prompt exclusion patterns" });
    await expect(card).toContainText("not redacted");
    for (const pattern of ["*/acme/secret*", "*/bob/*", "*/nomatch/*"]) {
      await card.getByLabel("Add a pattern").fill(pattern);
      await card.getByRole("button", { name: "Add", exact: true }).click();
    }
    await card.getByRole("button", { name: "Preview matches" }).click();
    await expect(card).toContainText("acme/secret-x");
    await expect(card).toContainText("acme/other (via fork alias)");
    await expect(card).toContainText("Matches no repository");

    await card.getByRole("button", { name: "Save", exact: true }).click();
    await expect(card.getByRole("dialog")).toContainText("*/nomatch/*");
    expect(state.sent.filter((s) => s.method === "PUT")).toHaveLength(0);
    await card.getByRole("button", { name: "Save anyway" }).click();
    await expect.poll(() => state.sent.filter((s) => s.method === "PUT").length).toBe(1);
    expect(field(state.sent.find((s) => s.method === "PUT")?.body, "value")).toEqual([
      "*/acme/secret*",
      "*/bob/*",
      "*/nomatch/*",
    ]);
  });

  // ADM-002, RET-012
  test("leaver processing offers Never or 1 to 60 and explains the revocation", async ({ page }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/settings");
    const card = page.getByRole("region", { name: "Leaver processing" });
    await expect(card).toContainText("credentials revoked by leaver processing that many days later");
    await card.getByLabel("Never").check();
    await card.getByRole("button", { name: "Save" }).click();
    await expect.poll(() => state.sent.length).toBe(1);
    expect(field(state.sent[0]?.body, "value")).toBeNull();
    await expect(card.getByLabel("Never")).toBeChecked();
    await card.getByLabel("Never").uncheck();
    await card.getByLabel("Leaver processing", { exact: true }).fill("61");
    await card.getByRole("button", { name: "Save" }).click();
    await expect(card.getByRole("alert")).toContainText("from 1 to 60");
  });

  // ADM-002 (seat costs table)
  test("seat costs are an editable table", async ({ page }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/settings");
    const card = page.getByRole("region", { name: "Seat costs" });
    await card.getByRole("button", { name: "Add a row" }).click();
    await card.getByLabel("Product 1").fill("claude");
    await card.getByLabel("Monthly price 1").fill("25");
    await card.getByRole("button", { name: "Save" }).click();
    await expect.poll(() => state.sent.length).toBe(1);
    expect(field(state.sent[0]?.body, "value")).toEqual([
      { product: "claude", monthly_price: 25, currency: "USD", licence_group_id: null },
    ]);
  });

  // ADM-005, ADM-006
  test("identity: choose a login, search a person, link", async ({ page }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/identity");
    await expect(page.getByRole("row", { name: /old@personal.example/ })).toContainText("3");
    await page.getByRole("button", { name: "Choose octo-old" }).click();
    const link = page.getByRole("button", { name: "Link", exact: true });
    await expect(link).toBeDisabled();
    await page.getByLabel("Find a person").fill("ali");
    await page.getByRole("button", { name: "Search" }).click();
    await page.getByRole("button", { name: /Alice Adams/ }).click();
    await expect(link).toBeEnabled();
    await link.click();
    await expect.poll(() => state.sent.length).toBe(1);
    expect(state.sent[0]?.body).toEqual({
      kind: "github",
      github_user_id: "4242",
      person_id: ALICE.person_id,
    });
    expect(state.sent[0]?.csrf).toBe("gitai-web");
  });

  // ADM-003, T24-R12
  test("agents: the table shows source and status, the text says author or committer, an identity can be added and disabled", async ({
    page,
  }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/agents");
    await expect(page.getByText("match the commit's author or its committer")).toBeVisible();
    await expect(page.getByRole("row", { name: /claude\[bot\]/ })).toContainText("github");
    await expect(page.getByRole("row", { name: /dependabot\[bot\]/ })).toContainText("automation");
    await expect(page.getByRole("row", { name: /old-bot\[bot\]/ })).toContainText("Disabled");
    await page.getByLabel("Pattern").fill("my-bot[bot]");
    await page.getByLabel("Agent", { exact: true }).fill("my-bot");
    await page.getByRole("button", { name: "Add identity" }).click();
    await expect.poll(() => state.sent.filter((s) => s.method === "POST").length).toBe(1);
    expect(state.sent[0]?.body).toEqual({ match_kind: "login", pattern: "my-bot[bot]", agent: "my-bot" });
    await page.getByRole("button", { name: "Disable claude[bot]" }).click();
    await expect.poll(() => state.sent.filter((s) => s.method === "DELETE").length).toBe(1);
    await expect(page.getByRole("status")).toContainText("disabled for this organisation");
  });

  // ADM-014, IDN-041, IDN-040
  test("teams: set and clear a parent, manage managers (Entra rows are read-only), set a role", async ({
    page,
  }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/teams");
    await expect(page.getByRole("row", { name: /Platform/ })).toContainText("Entra");
    await expect(page.getByRole("row", { name: /Payments/ })).toContainText("Manual");
    await page.getByLabel("Parent of Payments").selectOption(TEAM_X);
    await expect.poll(() => state.sent.length).toBe(1);
    expect(state.sent[0]?.path).toBe(`/v1/admin/teams/${TEAM_Y}/parent`);
    expect(state.sent[0]?.body).toEqual({ parent_team_id: TEAM_X });
    await page.getByRole("button", { name: "Clear parent of Payments" }).click();

    await page.getByRole("button", { name: "Managers of Platform" }).click();
    const entra = page.getByRole("listitem").filter({ hasText: "Erin Entra" });
    await expect(entra).toContainText("from Entra");
    await expect(entra.getByRole("button")).toHaveCount(0);
    await page.getByRole("button", { name: "Remove Alice Adams" }).click();
    await expect.poll(() => state.sent.some((s) => s.method === "DELETE")).toBe(true);

    await page.getByLabel("Find a person").last().fill("ali");
    await page.getByRole("button", { name: "Search" }).last().click();
    await page
      .getByRole("button", { name: /Alice Adams \(/ })
      .last()
      .click();
    await page.getByLabel("Role").selectOption("manager");
    await page.getByRole("button", { name: "Set role" }).click();
    await expect(page.getByText("Alice Adams is now manager")).toBeVisible();
  });

  // ADM-004, ADM-007
  test("repos: aliases (only manual rows can be removed) and the production signal", async ({ page }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/repos");
    await expect(page.getByRole("row", { name: /old\/alpha/ }).getByRole("button")).toHaveCount(0);
    await page.getByLabel("Alias URL").fill("https://github.com/someone/alpha-fork2");
    await page.getByLabel("Repository", { exact: true }).first().selectOption(REPO_ALPHA);
    await page.getByRole("button", { name: "Add alias" }).click();
    await expect.poll(() => state.sent.filter((s) => s.path === "/v1/admin/repo-aliases").length).toBe(1);
    expect(state.sent[0]?.body).toEqual({
      url: "https://github.com/someone/alpha-fork2",
      repo_id: REPO_ALPHA,
    });

    await expect(page.getByRole("row", { name: /acme\/alpha/ }).last()).toContainText("tag_pattern: v*");
    await page.getByLabel("Applies to").selectOption(REPO_ALPHA);
    await page.getByLabel("Provider").selectOption("release_tag");
    await page.getByLabel("Tag pattern").fill("v*");
    await page.getByRole("button", { name: "Save production signal" }).click();
    await expect.poll(() => state.sent.some((s) => s.path === "/v1/admin/production-config")).toBe(true);
    const put = state.sent.find((s) => s.path === "/v1/admin/production-config");
    expect(put?.body).toEqual({
      repo_id: REPO_ALPHA,
      provider: "release_tag",
      params: { tag_pattern: "v*" },
    });
  });

  // ADM-012
  test("audit: filters go to the api and Load more appends the next page", async ({ page }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/audit");
    await expect(page.getByRole("row", { name: /settings.min_team_size/ })).toContainText(
      "2026-12-05 10:00:00",
    );
    await page.getByRole("button", { name: "Load more" }).click();
    await expect(page.getByRole("row", { name: /team.parent_set/ })).toBeVisible();
    await expect(page.getByRole("row", { name: /settings.min_team_size/ })).toBeVisible();
    await page.getByLabel("Action").fill("settings.min_team_size");
    await page.getByRole("button", { name: "Apply filters" }).click();
    await expect
      .poll(() => state.sent.some((s) => s.path.includes("action=settings.min_team_size")))
      .toBe(true);
  });

  // ADM-009 (the page), OTL-009
  test("otel: an admin without a platform role is told platform administrators manage sources", async ({
    page,
  }) => {
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, newState());
    await page.goto("/o/acme/admin/otel");
    await expect(page.getByText("OTel sources are managed by platform administrators")).toBeVisible();
  });

  // ADM-009 (the page), OTL-009, OTL-014
  test("otel: onboarding posts the allow-list without content attributes and shows the snippet", async ({
    page,
  }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin", { platform_roles: ["operator"] }));
    await mockAdminApi(page, state);
    await page.route(/\/v1\/platform\/otel-sources$/, (route) => json(route, 200, { items: SOURCES }));
    await page.route(/\/v1\/platform\/otel-sources\/codex-cli\/onboard$/, (route) => {
      state.sent.push({
        method: "POST",
        path: new URL(route.request().url()).pathname,
        body: route.request().postDataJSON(),
        csrf: route.request().headers()["x-requested-with"],
        org: route.request().headers()["x-gitai-org"],
      });
      return json(route, 200, {
        ...SOURCES[0],
        status: "onboarded",
        collector_snippet: "routing: codex-cli # snippet",
      });
    });
    await page.goto("/o/acme/admin/otel");
    await page.getByRole("button", { name: "Onboard codex-cli" }).click();
    // the starting point is exactly the shipped Claude Code allow-list (TS28 item 2 wins over the OTL-009 substring rule)
    const prefilled = await page.getByLabel("Allowed logs attributes").inputValue();
    for (const name of ["prompt.id", "tool_input_size_bytes", "tool_result_size_bytes", "request_id"]) {
      expect(prefilled.split("\n")).toContain(name);
    }
    await page.getByRole("button", { name: "Onboard source" }).click();
    await expect(page.getByText("routing: codex-cli # snippet")).toBeVisible();
    expect(state.sent.some((s) => s.path.includes("onboard"))).toBe(true);
    await page.reload();
    await page.getByRole("button", { name: "Onboard codex-cli" }).click();
    state.sent.length = 0;

    // a content attribute is refused in the page
    const logs = page.getByLabel("Allowed logs attributes");
    for (const bad of [
      "user_prompt",
      "tool_input",
      "tool_output",
      "assistant_response",
      "raw_body",
      "log_body",
    ]) {
      await logs.fill(`event.name\n${bad}`);
      await page.getByRole("button", { name: "Onboard source" }).click();
      await expect(page.getByText(`never allowed: ${bad}`)).toBeVisible();
    }
    expect(state.sent.filter((s) => s.path.includes("onboard"))).toHaveLength(0);
    await logs.fill("event.name\nuser_prompt");
    await page.getByRole("button", { name: "Onboard source" }).click();
    await expect(page.getByText("never allowed: user_prompt")).toBeVisible();
    expect(state.sent.filter((s) => s.path.includes("onboard"))).toHaveLength(0);

    await logs.fill("event.name\nmodel");
    await page.getByRole("button", { name: "Onboard source" }).click();
    await expect(page.getByText("routing: codex-cli # snippet")).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy snippet" })).toBeVisible();
    const post = state.sent.find((s) => s.path.includes("onboard"));
    expect(post?.path).toBe("/v1/platform/otel-sources/codex-cli/onboard");
    expect(post?.org).toBeUndefined();
    expect(field(field(post?.body, "allow_list"), "keep_log_body")).toBe(false);
    expect(field(field(post?.body, "allow_list"), "logs")).toEqual(["event.name", "model"]);
    expect(field(post?.body, "cost_source")).toBe("otel");
  });

  // T50-q3: the budgets page picks a team from GET /v1/teams and a person from the people search
  test("budgets: a team select and a person search replace the id fields", async ({ page }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.route(/\/v1\/admin\/budgets$/, (route) => {
      if (route.request().method() === "PUT") {
        state.sent.push({
          method: "PUT",
          path: "/v1/admin/budgets",
          body: route.request().postDataJSON(),
          csrf: undefined,
          org: undefined,
        });
        return json(route, 200, {
          id: "b1",
          scope_kind: "team",
          scope_id: TEAM_X,
          name: "Platform",
          monthly_usd: 100,
          alert_percents: [80, 100],
        });
      }
      return json(route, 200, { budgets: [] });
    });
    const paths: string[] = [];
    page.on("request", (r) => paths.push(new URL(r.url()).pathname));
    await page.goto("/o/acme/admin/budgets");
    await expect.poll(() => paths.includes("/v1/admin/teams")).toBe(true);
    await expect(page.getByLabel("Team id")).toHaveCount(0);
    await page.getByLabel("Team", { exact: true }).selectOption(TEAM_X);
    await page.getByLabel("Monthly budget (USD, API-equivalent)").fill("100");
    await page.getByRole("button", { name: "Save budget" }).click();
    await expect.poll(() => state.sent.filter((s) => s.path === "/v1/admin/budgets").length).toBe(1);
    expect(state.sent.find((s) => s.path === "/v1/admin/budgets")?.body).toMatchObject({
      scope_kind: "team",
      scope_id: TEAM_X,
      monthly_usd: 100,
    });
    await page.getByLabel("Applies to").selectOption("person");
    await expect(page.getByLabel("Person id")).toHaveCount(0);
    await page.getByLabel("Find a person").fill("ali");
    await page.getByRole("button", { name: "Search" }).click();
    await page.getByRole("button", { name: /Alice Adams/ }).click();
    await page.getByLabel("Monthly budget (USD, API-equivalent)").fill("50");
    await page.getByRole("button", { name: "Save budget" }).click();
    await expect.poll(() => state.sent.filter((s) => s.path === "/v1/admin/budgets").length).toBe(2);
    expect(state.sent.filter((s) => s.path === "/v1/admin/budgets")[1]?.body).toMatchObject({
      scope_kind: "person",
      scope_id: ALICE.person_id,
    });
  });
});

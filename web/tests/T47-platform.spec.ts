import { expect, test, type Page } from "@playwright/test";
import { field, json, mockSession, sessionOf } from "./e2e/helpers";

// T47 platform pages (ORG-001, ORG-009, ORG-011, ORG-012, ORG-013, IDN-042; 09 section 10 G37 item 6). The api is mocked with
// `page.route`: every request that is not a GET is recorded, with the CSRF header and the org header (none on /v1/platform/*).
const ORG_A = { id: "0190d3f2-0000-7000-8000-0000000000a1", slug: "acme", name: "Acme" };
const ORG_B = { id: "0190d3f2-0000-7000-8000-0000000000a2", slug: "globex", name: "Globex" };
const INSTALLATION = "0190d3f2-0000-7000-8000-0000000000c1";
const GRANT_MANUAL = "0190d3f2-0000-7000-8000-0000000000d1";
const GRANT_ENTRA = "0190d3f2-0000-7000-8000-0000000000d2";
const REQUEST = "0190d3f2-0000-7000-8000-0000000000e1";
const PERSON = "0190d3f2-0000-7000-8000-0000000000f1";

type Sent = {
  method: string;
  path: string;
  body: unknown;
  csrf: string | undefined;
  org: string | undefined;
};

const org = (o: { id: string; slug: string; name: string }, installs: unknown[] = []) => ({
  ...o,
  is_default: o.slug === "acme",
  directory_source: "manual",
  oidc_provider_id: null,
  entra_groups: [{ group_id: "grp-1", priority: 5 }],
  installations: installs,
});

async function mockPlatform(page: Page): Promise<Sent[]> {
  const sent: Sent[] = [];
  const answers: Record<string, unknown> = {
    "/v1/platform/overview": {
      orgs: [
        {
          org_id: ORG_A.id,
          slug: "acme",
          name: "Acme",
          m01_pct_ai: 0.42,
          m03_coverage: 0.9,
          m31_seat_cost_usd: 120,
          members: 7,
          repos: 3,
          last_ingest_at: null,
        },
        {
          org_id: ORG_B.id,
          slug: "globex",
          name: "Globex",
          m01_pct_ai: null,
          m03_coverage: null,
          m31_seat_cost_usd: null,
          members: 1,
          repos: 0,
          last_ingest_at: null,
        },
      ],
    },
    "/v1/platform/orgs": {
      items: [org(ORG_A, [{ id: INSTALLATION, account_login: "acme-inc", provider: "github" }]), org(ORG_B)],
    },
    "/v1/platform/settings": {
      items: [
        { key: "min_team_size", value: 5, source: "builtin", locked: false, overridden_by_orgs: 2 },
        { key: "per_person_views", value: false, source: "deployment", locked: true, overridden_by_orgs: 0 },
      ],
    },
    "/v1/platform/roles": {
      items: [
        {
          id: GRANT_MANUAL,
          person_id: PERSON,
          email: "ops@example.test",
          display_name: "Ops",
          role: "operator",
          org_ids: null,
          source: "manual",
        },
        {
          id: GRANT_ENTRA,
          person_id: PERSON,
          email: "root@example.test",
          display_name: "Root",
          role: "superuser",
          org_ids: null,
          source: "entra",
        },
      ],
    },
    "/v1/platform/health": {
      orgs: [
        {
          org_id: ORG_A.id,
          slug: "acme",
          name: "Acme",
          members: 7,
          installations: 1,
          repos: 3,
          last_ingest_at: null,
          queue_depth: 2,
          failed_jobs: 1,
        },
      ],
      deployment: {
        queue_depth: 0,
        failed_jobs: 0,
        facts_sync_lag_seconds: { fact_pr: 12, fact_push: null },
      },
    },
    "/v1/platform/oidc-providers": {
      items: [
        {
          id: "idp-one",
          name: "Example IdP",
          issuer_url: "https://idp.example.com",
          client_id: "c1",
          scopes: "openid",
          has_secret: true,
        },
      ],
    },
    "/v1/platform/erasure-requests": {
      items: [
        {
          id: REQUEST,
          person_id: PERSON,
          mode: "erasure",
          scope: "all",
          status: "awaiting_platform",
          created_at: "2026-12-01T10:00:00.000Z",
          report: null,
        },
      ],
    },
  };
  await page.route("**/v1/platform/**", (route) => {
    const req = route.request();
    const url = new URL(req.url());
    if (req.method() === "GET") {
      const body = answers[url.pathname];
      return body === undefined
        ? json(route, 404, { error: { code: "not_found", message: "no mock" } })
        : json(route, 200, body);
    }
    const headers = req.headers();
    sent.push({
      method: req.method(),
      path: url.pathname,
      body: req.postData() === null ? undefined : JSON.parse(req.postData() ?? "null"),
      csrf: headers["x-requested-with"],
      org: headers["x-gitai-org"],
    });
    return json(
      route,
      req.method() === "DELETE" ? 204 : 200,
      req.method() === "DELETE" ? null : { ok: true },
    );
  });
  return sent;
}

const superuser = () => sessionOf("member", { platform_roles: ["superuser"], platform_data_access: true });

test.describe("platform pages", () => {
  // ORG-012, ORG-009, ORG-011, ORG-001, IDN-042
  const PAGES: { path: string; heading: string }[] = [
    { path: "/platform", heading: "Platform" },
    { path: "/platform/orgs", heading: "Platform orgs" },
    { path: "/platform/settings", heading: "Platform settings" },
    { path: "/platform/roles", heading: "Platform roles" },
    { path: "/platform/health", heading: "Platform health" },
    { path: "/platform/providers", heading: "Sign-in providers" },
    { path: "/platform/erasure", heading: "Platform erasure" },
  ];
  for (const { path, heading } of PAGES) {
    test(`a superuser sees ${path}`, async ({ page }) => {
      await mockSession(page, superuser());
      await mockPlatform(page);
      await page.goto(path);
      await expect(page.getByRole("heading", { name: heading, exact: true })).toBeVisible();
      await expect(page.getByText("You need platform access")).toHaveCount(0);
    });
  }

  test("the overview shows M01, M03 and M31 per org, labels the counts and shows no data, never zero", async ({
    page,
  }) => {
    await mockSession(page, superuser());
    await mockPlatform(page);
    await page.goto("/platform");
    await expect(page.getByRole("link", { name: "Acme", exact: true })).toHaveAttribute("href", "/o/acme");
    await expect(page.getByText("42.0%")).toBeVisible();
    await expect(page.getByText("$120.00")).toBeVisible();
    await expect(page.getByText("no data").first()).toBeVisible();
    await expect(page.getByText("operational counts, not metrics")).toBeVisible();
  });

  test("an operator sees the landing page and setup, not roles, erasure or org data", async ({ page }) => {
    await mockSession(
      page,
      sessionOf("member", { platform_roles: ["operator"], platform_data_access: true }),
    );
    await mockPlatform(page);
    await page.goto("/platform");
    await expect(page.getByRole("link", { name: "Deployment settings" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Platform roles" })).toHaveCount(0);
    await expect(page.getByText("M01")).toHaveCount(0);
    await page.goto("/platform/roles");
    await expect(page.getByText("You need platform access")).toBeVisible();
    await page.goto("/platform/erasure");
    await expect(page.getByText("You need platform access")).toBeVisible();
  });

  test("an analyst may open the landing page and health, not setup", async ({ page }) => {
    await mockSession(page, sessionOf("member", { platform_roles: ["analyst"], platform_data_access: true }));
    await mockPlatform(page);
    await page.goto("/platform/health");
    await expect(page.getByRole("heading", { name: "Platform health" })).toBeVisible();
    await page.goto("/platform/orgs");
    await expect(page.getByText("You need platform access")).toBeVisible();
  });

  test("the Platform link is absent for members and /platform is refused", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await page.goto("/o/acme/");
    await expect(page.getByRole("link", { name: "Platform", exact: true })).toHaveCount(0);
    await page.goto("/platform");
    await expect(page.getByText("You need platform access")).toBeVisible();
  });

  // ORG-001, ORG-013
  test("orgs: create, rename, map a group, move an installation; platform calls carry the CSRF header and no org", async ({
    page,
  }) => {
    await mockSession(page, superuser());
    const sent = await mockPlatform(page);
    await page.goto("/platform/orgs");
    await page.getByLabel("Name", { exact: true }).fill("Initech");
    await page.getByLabel("Slug").fill("initech");
    await page.getByRole("button", { name: "Create org" }).click();
    await expect(page.getByText("Org created.")).toBeVisible();
    await page.getByLabel("New name for acme").fill("Acme Corp");
    await page.getByRole("button", { name: "Rename acme" }).click();
    await expect(page.getByText("Org renamed.")).toBeVisible();
    await page.getByLabel("Group id for globex").fill("grp-9");
    await page.getByLabel("Priority for globex").fill("7");
    await page.getByRole("button", { name: "Map group to globex" }).click();
    await expect(page.getByText("Group mapped.")).toBeVisible();
    await page.getByLabel("Move acme-inc to").selectOption(ORG_B.id);
    await expect(page.getByText("Move queued.")).toBeVisible();
    const writes = sent.map((s) => [s.method, s.path, s.body]);
    expect(writes).toEqual([
      ["POST", "/v1/platform/orgs", { name: "Initech", slug: "initech" }],
      ["PATCH", `/v1/platform/orgs/${ORG_A.id}`, { name: "Acme Corp" }],
      ["PUT", `/v1/platform/orgs/${ORG_B.id}/entra-groups/grp-9`, { priority: 7 }],
      ["PUT", `/v1/platform/installations/${INSTALLATION}`, { org_id: ORG_B.id }],
    ]);
    expect(sent.every((s) => s.csrf === "gitai-web" && s.org === undefined)).toBe(true);
  });

  // ORG-011
  test("settings: save sends the parsed value and the lock; invalid JSON sends nothing", async ({ page }) => {
    await mockSession(page, superuser());
    const sent = await mockPlatform(page);
    await page.goto("/platform/settings");
    await page.getByLabel("Value of min_team_size").fill("{oops");
    await page.getByRole("button", { name: "Save min_team_size" }).click();
    await expect(page.getByText("not valid JSON")).toBeVisible();
    expect(sent).toHaveLength(0);
    await page.getByLabel("Value of min_team_size").fill("8");
    await page.getByLabel("Lock min_team_size").check();
    await page.getByRole("button", { name: "Save min_team_size" }).click();
    await expect(page.getByText("min_team_size saved.")).toBeVisible();
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
      ["PUT", "/v1/platform/settings/min_team_size", { value: 8, locked: true }],
    ]);
  });

  // ORG-009
  test("roles: only manual grants can be removed; a grant posts the email and role", async ({ page }) => {
    await mockSession(page, superuser());
    const sent = await mockPlatform(page);
    await page.goto("/platform/roles");
    await expect(page.getByRole("button", { name: "Remove superuser of root@example.test" })).toHaveCount(0);
    await expect(page.getByText("Change the Entra group")).toBeVisible();
    await page.getByRole("button", { name: "Remove operator of ops@example.test" }).click();
    await expect(page.getByText("Role removed.")).toBeVisible();
    await page.getByLabel("Email of the person").fill("new@example.test");
    await page.getByLabel("Role", { exact: true }).selectOption("analyst");
    await page.getByLabel("Acme").check();
    await page.getByRole("button", { name: "Grant role" }).click();
    await expect(page.getByText("Role granted.")).toBeVisible();
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
      ["DELETE", `/v1/platform/roles/${GRANT_MANUAL}`, undefined],
      ["POST", "/v1/platform/roles", { email: "new@example.test", role: "analyst", org_ids: [ORG_A.id] }],
    ]);
  });

  // IDN-042
  test("providers: the secret is sent once and never shown", async ({ page }) => {
    await mockSession(page, superuser());
    const sent = await mockPlatform(page);
    await page.goto("/platform/providers");
    await expect(page.getByRole("cell", { name: /Stored/ })).toBeVisible();
    await page.getByLabel("Id", { exact: true }).fill("idp-two");
    await page.getByLabel("Name", { exact: true }).fill("Second");
    await page.getByLabel("Issuer URL").fill("https://two.example.com");
    await page.getByLabel("Client id", { exact: true }).fill("c2");
    await page.getByLabel("Client secret").fill("s3cret-value");
    await page.getByRole("button", { name: "Add provider" }).click();
    await expect(page.getByText("Provider added.")).toBeVisible();
    expect(sent).toHaveLength(1);
    expect(field(sent[0]?.body, "client_secret")).toBe("s3cret-value");
    await expect(page.getByText("s3cret-value")).toHaveCount(0);
    await expect(page.getByLabel("Client secret")).toHaveValue("");
  });

  // 09 G37 item 6
  test("erasure: approve, reject with a reason, and a direct start needs a confirmation", async ({
    page,
  }) => {
    await mockSession(page, superuser());
    const sent = await mockPlatform(page);
    await page.goto("/platform/erasure");
    await page.getByRole("button", { name: `Approve ${PERSON}` }).click();
    await expect(page.getByText("Approved: the erasure is queued.")).toBeVisible();
    await page.getByRole("button", { name: `Reject ${PERSON}` }).click();
    await page.getByLabel("Reason (optional)").fill("not authorised");
    await page.getByRole("button", { name: "Confirm rejection" }).click();
    await expect(page.getByText("Rejected.")).toBeVisible();
    await page.getByLabel("Person id").fill(PERSON);
    await page.getByRole("button", { name: "Start erasure" }).click();
    expect(sent).toHaveLength(2);
    await page.getByRole("button", { name: "Confirm erasure" }).click();
    await expect(page.getByText("Erasure queued.")).toBeVisible();
    expect(sent.map((s) => [s.method, s.path, s.body])).toEqual([
      ["POST", `/v1/platform/erasure-requests/${REQUEST}/approve`, undefined],
      ["POST", `/v1/platform/erasure-requests/${REQUEST}/reject`, { reason: "not authorised" }],
      ["POST", "/v1/platform/erasure", { person_id: PERSON, mode: "erasure" }],
    ]);
  });

  test("health lists the counts and the lag of each fact table", async ({ page }) => {
    await mockSession(page, sessionOf("member", { platform_roles: ["analyst"], platform_data_access: true }));
    await mockPlatform(page);
    await page.goto("/platform/health");
    await expect(page.getByRole("cell", { name: "fact_pr", exact: true })).toBeVisible();
    await expect(page.getByRole("cell", { name: "12", exact: true })).toBeVisible();
    await expect(page.getByRole("cell", { name: "no data" })).toBeVisible();
  });
});

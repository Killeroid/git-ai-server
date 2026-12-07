import { expect, test, type Page } from "@playwright/test";
import { field, json, mockSession, sessionOf } from "./e2e/helpers";

// T48 pages: /o/acme/admin/members (invite, CSV import with per-row results, removal), /join-requests (approve, reject,
// allowed domains) and /sign-in (the emailed-code switches). IDN-045, IDN-046, IDN-047, ORG-017, ORG-018, ORG-019.
// The api is mocked with page.route; the request bodies are checked against the routes of directory_admin.ts.

type Sent = {
  method: string;
  path: string;
  body: unknown;
  csrf: string | undefined;
  org: string | undefined;
};

const BOB = {
  person_id: "0190d3f2-0000-7000-8000-0000000000b1",
  display_name: "Bob Builder",
  email: "bob@acme.test",
};
const REQUEST = {
  id: "0190d3f2-0000-7000-8000-0000000000c1",
  person_id: "0190d3f2-0000-7000-8000-0000000000b2",
  display_name: "Cleo Newcomer",
  email: "cleo@acme.test",
  status: "pending",
  requested_at: "2026-12-01T09:00:00.000Z",
  decided_at: null,
  decided_by: null,
  reason: null,
  held_batches: 3,
  held_bytes: 2048,
  held_until: "2026-12-08T09:00:00.000Z",
};

function record(page: Page, sent: Sent[]): void {
  page.on("request", (req) => {
    const path = new URL(req.url()).pathname;
    if (req.method() !== "GET" && (path.startsWith("/v1/") || path.startsWith("/auth/email-code/"))) {
      let body: unknown = null;
      try {
        body = req.postDataJSON();
      } catch {
        body = req.postData();
      }
      sent.push({
        method: req.method(),
        path: new URL(req.url()).pathname,
        body,
        csrf: req.headers()["x-requested-with"],
        org: req.headers()["x-gitai-org"],
      });
    }
  });
}

test.describe("members page", () => {
  // ORG-017
  test("a member is told to ask an administrator", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await page.goto("/o/acme/admin/members");
    await expect(page.getByText("You need administrator access")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Invite a person" })).toHaveCount(0);
  });

  // ORG-017, IDN-047
  test("invite sends the form and says the person was emailed", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    const sent: Sent[] = [];
    record(page, sent);
    await page.route("**/v1/admin/invites", (route) =>
      json(route, 201, { person_id: BOB.person_id, created: true, membership_added: true }),
    );
    await page.goto("/o/acme/admin/members");
    await page.getByLabel("Email", { exact: true }).fill("New.Person@acme.test");
    await page.getByLabel("Name (optional)").fill("New Person");
    await page.getByLabel("Role").selectOption("manager");
    await page.getByLabel("Teams (optional)").fill("Platform; Core");
    await page.getByRole("button", { name: "Invite", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "has been emailed" })).toBeVisible();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      method: "POST",
      path: "/v1/admin/invites",
      csrf: "gitai-web",
      org: "acme",
    });
    expect(sent[0]?.body).toEqual({
      email: "New.Person@acme.test",
      name: "New Person",
      role: "manager",
      teams: ["Platform", "Core"],
    });
  });

  // ORG-017
  test("an existing member is reported as such", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await page.route("**/v1/admin/invites", (route) =>
      json(route, 200, { person_id: BOB.person_id, created: false, membership_added: false }),
    );
    await page.goto("/o/acme/admin/members");
    await page.getByLabel("Email", { exact: true }).fill("bob@acme.test");
    await page.getByRole("button", { name: "Invite", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "member already" })).toBeVisible();
  });

  // ORG-017: a refusal from the api is shown in plain words
  test("an api error is shown", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await page.route("**/v1/admin/invites", (route) =>
      json(route, 400, { error: { code: "invalid_request", message: 'unknown team "Nope"' } }),
    );
    await page.goto("/o/acme/admin/members");
    await page.getByLabel("Email", { exact: true }).fill("x@acme.test");
    await page.getByRole("button", { name: "Invite", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: 'unknown team "Nope"' })).toBeVisible();
  });

  // ORG-017: CSV upload with a result for every row; an error means nothing was imported
  test("csv import shows a result per row and says when nothing was imported", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    const sent: Sent[] = [];
    record(page, sent);
    await page.route("**/v1/admin/invites/import", (route) =>
      json(route, 200, {
        committed: false,
        results: [
          { row: 2, email: "ok@acme.test", status: "ok" },
          { row: 3, email: "bad", status: "error", error: "not an email address" },
        ],
      }),
    );
    await page.goto("/o/acme/admin/members");
    await expect(page.getByRole("button", { name: "Import" })).toBeDisabled();
    await page.getByLabel("CSV file").setInputFiles({
      name: "people.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("email,name,role,teams\nok@acme.test,Ok,member,\nbad,Bad,member,\n"),
    });
    await page.getByRole("button", { name: "Import" }).click();
    await expect(page.getByText("Nothing was imported")).toBeVisible();
    const rows = page.getByRole("table", { name: "Import results" }).getByRole("row");
    await expect(rows.filter({ hasText: "not an email address" })).toContainText("Error");
    await expect(rows.filter({ hasText: "ok@acme.test" })).toContainText("Ready");
    expect(sent[0]?.path).toBe("/v1/admin/invites/import");
    expect(field(sent[0]?.body, "csv")).toBe(
      "email,name,role,teams\nok@acme.test,Ok,member,\nbad,Bad,member,\n",
    );
  });

  test("a committed import says so", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await page.route("**/v1/admin/invites/import", (route) =>
      json(route, 200, { committed: true, results: [{ row: 2, email: "ok@acme.test", status: "created" }] }),
    );
    await page.goto("/o/acme/admin/members");
    await page.getByLabel("CSV file").setInputFiles({
      name: "p.csv",
      mimeType: "text/csv",
      buffer: Buffer.from("email,name,role,teams\nok@acme.test,Ok,member,\n"),
    });
    await page.getByRole("button", { name: "Import" }).click();
    await expect(page.getByRole("status").filter({ hasText: "Imported." })).toBeVisible();
    await expect(page.getByRole("row", { name: /ok@acme.test/ })).toContainText("Invited (new person)");
  });

  // ORG-017 (G39 item 9): removal asks first
  test("removing a member asks for confirmation first", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    const sent: Sent[] = [];
    record(page, sent);
    await page.route(/\/v1\/admin\/people\?/, (route) => json(route, 200, { items: [BOB] }));
    await page.route(/\/v1\/admin\/memberships\//, (route) => json(route, 202, { erasure_request_id: "e1" }));
    await page.goto("/o/acme/admin/members");
    await page.getByLabel("Find a person").fill("bob");
    await page.getByRole("button", { name: "Search" }).click();
    await page.getByRole("button", { name: /Bob Builder/ }).click();
    await page.getByRole("button", { name: "Remove from this organisation" }).click();
    expect(sent).toHaveLength(0);
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(sent).toHaveLength(0);
    await page.getByRole("button", { name: "Remove from this organisation" }).click();
    await page
      .getByRole("dialog", { name: "Remove Bob Builder?" })
      .getByRole("button", { name: "Remove" })
      .click();
    await expect(page.getByRole("status").filter({ hasText: "is being removed" })).toBeVisible();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({
      method: "DELETE",
      path: `/v1/admin/memberships/${BOB.person_id}`,
      org: "acme",
    });
  });
});

test.describe("join requests page", () => {
  async function mock(page: Page, items: unknown[] = [REQUEST]): Promise<void> {
    await page.route(/\/v1\/admin\/join-requests(\?|$)/, (route) => json(route, 200, { items }));
    await page.route("**/v1/admin/email-domains", (route) => {
      if (route.request().method() === "GET") {
        return json(route, 200, {
          items: [
            { domain: "acme.test", status: "approved" },
            { domain: "wait.test", status: "pending" },
          ],
        });
      }
      return json(route, 202, { domain: "new.test", status: "pending", created: true });
    });
  }

  // ORG-019
  test("approve asks for a role and teams and reports what happens to the held uploads", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    const sent: Sent[] = [];
    record(page, sent);
    await mock(page);
    await page.route(/\/join-requests\/[^/]+\/approve$/, (route) =>
      json(route, 200, {
        status: "approved",
        release: "queued",
        held_batches: 3,
        message: "The held uploads are being released.",
      }),
    );
    await page.goto("/o/acme/admin/join-requests");
    const row = page.getByRole("row", { name: /Cleo Newcomer/ });
    await expect(row).toContainText("3 (2 KB), kept until 2026-12-08");
    await row.getByRole("button", { name: "Approve" }).click();
    const dialog = page.getByRole("dialog", { name: "Approve Cleo Newcomer" });
    await dialog.getByLabel("Role").selectOption("manager");
    await dialog.getByLabel("Teams (optional)").fill("Core");
    expect(sent).toHaveLength(0);
    await dialog.getByRole("button", { name: "Approve" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "held uploads are being released" }),
    ).toBeVisible();
    expect(sent[0]).toMatchObject({
      method: "POST",
      path: `/v1/admin/join-requests/${REQUEST.id}/approve`,
      csrf: "gitai-web",
    });
    expect(sent[0]?.body).toEqual({ role: "manager", teams: ["Core"] });
  });

  // ORG-019
  test("reject sends the reason and says the held uploads are deleted", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    const sent: Sent[] = [];
    record(page, sent);
    await mock(page);
    await page.route(/\/join-requests\/[^/]+\/reject$/, (route) => json(route, 200, { status: "rejected" }));
    await page.goto("/o/acme/admin/join-requests");
    await page
      .getByRole("row", { name: /Cleo Newcomer/ })
      .getByRole("button", { name: "Reject" })
      .click();
    const dialog = page.getByRole("dialog", { name: "Reject Cleo Newcomer" });
    await dialog.getByLabel(/Reason/).fill("Not one of ours");
    await dialog.getByRole("button", { name: "Reject" }).click();
    await expect(
      page.getByRole("status").filter({ hasText: "held uploads are being deleted" }),
    ).toBeVisible();
    expect(sent[0]?.path).toBe(`/v1/admin/join-requests/${REQUEST.id}/reject`);
    expect(sent[0]?.body).toEqual({ reason: "Not one of ours" });
  });

  // ORG-022: an expired request warns that nothing will be released
  test("an expired request warns before approval", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await mock(page, [{ ...REQUEST, status: "expired", held_batches: 0, held_bytes: 0, held_until: null }]);
    await page.goto("/o/acme/admin/join-requests");
    await page
      .getByRole("row", { name: /Cleo Newcomer/ })
      .getByRole("button", { name: "Approve" })
      .click();
    await expect(page.getByText("nothing will be released")).toBeVisible();
  });

  // ORG-018
  test("domains are listed, added and removed", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    const sent: Sent[] = [];
    record(page, sent);
    await mock(page, []);
    await page.route("**/v1/admin/email-domains/*", (route) => route.fulfill({ status: 204 }));
    await page.goto("/o/acme/admin/join-requests");
    await expect(page.getByRole("list", { name: "Allowed domains" })).toContainText("acme.test");
    await expect(page.getByRole("listitem").filter({ hasText: "wait.test" })).toContainText(
      "Waiting for platform approval",
    );
    await expect(page.getByRole("listitem").filter({ hasText: "acme.test" })).toContainText("Approved");
    await page.getByLabel("Add a domain").fill("new.test");
    await page.getByRole("button", { name: "Add domain" }).click();
    await page.getByRole("button", { name: "Remove acme.test" }).click();
    await expect.poll(() => sent.length).toBe(2);
    expect(sent[0]).toMatchObject({
      method: "POST",
      path: "/v1/admin/email-domains",
      body: { domain: "new.test" },
    });
    expect(sent[1]).toMatchObject({ method: "DELETE", path: "/v1/admin/email-domains/acme.test" });
  });

  // ORG-018: a 409 from the api is shown
  test("a domain that belongs to another org is refused in plain words", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await mock(page, []);
    await page.route("**/v1/admin/email-domains", (route) =>
      route.request().method() === "GET"
        ? json(route, 200, { items: [] })
        : json(route, 409, { error: { code: "conflict", message: "that domain belongs to another org" } }),
    );
    await page.goto("/o/acme/admin/join-requests");
    await page.getByLabel("Add a domain").fill("taken.test");
    await page.getByRole("button", { name: "Add domain" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "belongs to another org" })).toBeVisible();
  });
});

test.describe("sign-in methods page", () => {
  // IDN-045
  test("the switches read and change the org", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    const sent: Sent[] = [];
    record(page, sent);
    let state = { email_code_enabled: false, email_code_for_admins: false, email_configured: true };
    await page.route("**/v1/admin/org", (route) => {
      const body: unknown = route.request().postDataJSON();
      state = {
        ...state,
        ...(typeof field(body, "email_code_enabled") === "boolean"
          ? { email_code_enabled: field(body, "email_code_enabled") === true }
          : {}),
      };
      return json(route, 200, state);
    });
    await page.goto("/o/acme/admin/sign-in");
    const enable = page.getByLabel("Allow sign-in with an emailed code");
    await expect(enable).not.toBeChecked();
    await enable.click();
    await expect(enable).toBeChecked();
    expect(sent.at(-1)).toMatchObject({
      method: "PATCH",
      path: "/v1/admin/org",
      body: { email_code_enabled: true },
    });
  });

  // IDN-047: without email the switches are disabled and say why
  test("without email the switches are disabled with an explanation", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await page.route("**/v1/admin/org", (route) =>
      json(route, 200, { email_code_enabled: false, email_code_for_admins: false, email_configured: false }),
    );
    await page.goto("/o/acme/admin/sign-in");
    await expect(page.getByText("Email is not set up on this deployment")).toBeVisible();
    await expect(page.getByLabel("Allow sign-in with an emailed code")).toBeDisabled();
    await expect(page.getByLabel("Also allow administrators to sign in with an emailed code")).toBeDisabled();
  });

  // IDN-047: the api's 409 is shown when it refuses
  test("an api refusal is shown", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await page.route("**/v1/admin/org", (route) =>
      route.request().postDataJSON() !== null &&
      field(route.request().postDataJSON(), "email_code_enabled") === true
        ? json(route, 409, { error: { code: "email_not_configured", message: "email is not configured" } })
        : json(route, 200, {
            email_code_enabled: false,
            email_code_for_admins: false,
            email_configured: true,
          }),
    );
    await page.goto("/o/acme/admin/sign-in");
    await page.getByLabel("Allow sign-in with an emailed code").click();
    await expect(page.getByRole("alert").filter({ hasText: "email is not configured" })).toBeVisible();
  });
});

test.describe("email code form on /login", () => {
  // IDN-045
  test("asks for a code, then signs in and goes to return_to", async ({ page }) => {
    await page.route("**/auth/discover", (route) => json(route, 200, { methods: ["email_code"] }));
    const sent: Sent[] = [];
    record(page, sent);
    await page.route("**/auth/email-code/request", (route) => json(route, 202, {}));
    await page.route("**/auth/email-code/verify", (route) => json(route, 200, sessionOf("member")));
    await page.route(
      (url) => url.pathname === "/o/acme/repos",
      (route) => route.fulfill({ status: 200, contentType: "text/html", body: "<p>repos</p>" }),
    );
    await page.goto("/login?return_to=/o/acme/repos");
    await page.getByLabel("Work email").fill("new.person@acme.test");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Email me a code" }).click();
    await expect(page.getByLabel("Sign-in code")).toBeVisible();
    await expect(page.getByRole("button", { name: "Sign in", exact: true })).toBeDisabled();
    await page.getByLabel("Sign-in code").fill("123456");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page).toHaveURL(/\/o\/acme\/repos$/);
    expect(sent.map((s) => s.path)).toEqual(["/auth/email-code/request", "/auth/email-code/verify"]);
    expect(sent[0]?.body).toEqual({ email: "new.person@acme.test" });
    expect(sent[1]?.body).toEqual({ email: "new.person@acme.test", code: "123456" });
  });

  // IDN-045: a wrong code and a rate limit are explained
  test("a wrong code and a rate limit are shown in plain words", async ({ page }) => {
    await page.route("**/auth/discover", (route) => json(route, 200, { methods: ["email_code"] }));
    await page.route("**/auth/email-code/request", (route) => json(route, 202, {}));
    await page.route("**/auth/email-code/verify", (route) =>
      json(route, 400, { error: { code: "code_invalid", message: "the code is not valid" } }),
    );
    await page.goto("/login");
    await page.getByLabel("Work email").fill("new.person@acme.test");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Email me a code" }).click();
    await page.getByLabel("Sign-in code").fill("000000");
    await page.getByRole("button", { name: "Sign in", exact: true }).click();
    await expect(page.getByRole("alert").filter({ hasText: "That code did not work" })).toBeVisible();
    await page.getByRole("button", { name: "Ask for a new code" }).click();
    await page.unroute("**/auth/email-code/request");
    await page.route("**/auth/email-code/request", (route) =>
      json(route, 429, { error: { code: "rate_limited", message: "too many requests" } }),
    );
    await page.getByRole("button", { name: "Email me a code" }).click();
    await expect(page.getByRole("alert").filter({ hasText: "Too many attempts" })).toBeVisible();
  });
});

test.describe("platform domain claims page", () => {
  const CLAIM = {
    domain: "claimed.test",
    status: "pending",
    org_id: "0190d3f2-0000-7000-8000-0000000000a2",
    org_slug: "globex",
    org_name: "Globex",
    decided_at: null,
  };

  // ORG-018: an operator approves and rejects
  test("an operator approves or rejects a claim", async ({ page }) => {
    await mockSession(page, sessionOf("member", { platform_roles: ["operator"] }));
    const sent: Sent[] = [];
    record(page, sent);
    await page.route(/\/v1\/platform\/email-domain-claims(\?|$)/, (route) =>
      json(route, 200, { items: [CLAIM] }),
    );
    await page.route(/\/email-domain-claims\/[^/]+\/(approve|reject)$/, (route) =>
      json(route, 200, { domain: "claimed.test", status: "approved" }),
    );
    await page.goto("/platform/domains");
    const row = page.getByRole("row", { name: /claimed.test/ });
    await expect(row).toContainText("Globex");
    await row.getByRole("button", { name: "Approve claimed.test" }).click();
    await expect(page.getByRole("status").filter({ hasText: "is approved for Globex" })).toBeVisible();
    await row.getByRole("button", { name: "Reject claimed.test" }).click();
    await expect(page.getByRole("status").filter({ hasText: "domain is free again" })).toBeVisible();
    expect(sent.map((x) => `${x.method} ${x.path}`)).toEqual([
      "POST /v1/platform/email-domain-claims/claimed.test/approve",
      "POST /v1/platform/email-domain-claims/claimed.test/reject",
    ]);
    expect(sent[0]?.csrf).toBe("gitai-web");
  });

  // ORG-009: an analyst is turned away
  test("an analyst cannot open the page", async ({ page }) => {
    await mockSession(page, sessionOf("member", { platform_roles: ["analyst"] }));
    await page.route(/\/v1\/platform\/email-domain-claims/, (route) =>
      json(route, 403, { error: { code: "forbidden", message: "no" } }),
    );
    await page.goto("/platform/domains");
    await expect(page.getByText("You need platform access")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Email domain claims" })).toHaveCount(0);
  });
});

test.describe("revoking an approved claim", () => {
  // R4: an approved row says Revoke, explains the effect and asks first
  test("revoke asks for confirmation and states what changes", async ({ page }) => {
    await mockSession(page, sessionOf("member", { platform_roles: ["superuser"] }));
    const sent: Sent[] = [];
    record(page, sent);
    const approved = {
      domain: "done.test",
      status: "approved",
      org_id: "o2",
      org_slug: "globex",
      org_name: "Globex",
      decided_at: "2026-12-01T09:00:00.000Z",
    };
    await page.route(/\/v1\/platform\/email-domain-claims(\?|$)/, (route) =>
      json(route, 200, { items: [approved] }),
    );
    await page.route(/\/email-domain-claims\/[^/]+\/reject$/, (route) =>
      json(route, 200, { domain: "done.test", status: "rejected" }),
    );
    await page.goto("/platform/domains?x=1");
    await page.getByRole("combobox").selectOption("approved");
    const row = page.getByRole("row", { name: /done.test/ });
    await expect(row.getByRole("button", { name: /Reject/ })).toHaveCount(0);
    await row.getByRole("button", { name: "Revoke done.test" }).click();
    const dialog = page.getByRole("dialog", { name: "Revoke done.test?" });
    await expect(dialog).toContainText("will no longer be able to use a code or ask to join Globex");
    await expect(dialog).toContainText("members already are not affected");
    expect(sent).toHaveLength(0);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect(sent).toHaveLength(0);
    await row.getByRole("button", { name: "Revoke done.test" }).click();
    await page
      .getByRole("dialog", { name: "Revoke done.test?" })
      .getByRole("button", { name: "Revoke", exact: true })
      .click();
    await expect(page.getByRole("status").filter({ hasText: "was revoked" })).toBeVisible();
    expect(sent.map((x) => `${x.method} ${x.path}`)).toEqual([
      "POST /v1/platform/email-domain-claims/done.test/reject",
    ]);
  });
});

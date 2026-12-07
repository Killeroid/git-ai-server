import { expect, test, type Page } from "@playwright/test";
import { field, json, mockSession, sessionOf } from "../e2e/helpers";

// ADM-016 (the /admin/erasure page), RET-005, RET-006, RET-012. The api is mocked with page.route; the person search
// (`GET /v1/admin/people?q=`, T40) is mocked too until T40 is merged.

const BOB = {
  person_id: "0190d3f2-0000-7000-8000-0000000000b1",
  display_name: "Bob Builder",
  email: "bob@acme.test",
};
const PENDING = {
  person_id: BOB.person_id,
  display_name: BOB.display_name,
  deactivated_at: "2026-11-01T08:00:00.000Z",
  due_at: "2026-12-01T08:00:00.000Z",
};

type Posted = { body: unknown; csrf: string | undefined; org: string | undefined };

/** Mocks the erasure routes; returns what was POSTed. */
async function mockApi(
  page: Page,
  opts: { pending?: unknown[]; requests?: unknown[]; people?: unknown[] } = {},
): Promise<Posted[]> {
  const posted: Posted[] = [];
  await page.route(/\/v1\/admin\/erasure\/pending$/, (route) =>
    json(route, 200, { items: opts.pending ?? [PENDING] }),
  );
  await page.route(/\/v1\/admin\/erasure$/, (route) => {
    const req = route.request();
    if (req.method() === "POST") {
      posted.push({
        body: req.postDataJSON(),
        csrf: req.headers()["x-requested-with"],
        org: req.headers()["x-gitai-org"],
      });
      const scope = field(req.postDataJSON(), "scope");
      return json(route, 201, {
        id: "0190d3f2-0000-7000-8000-0000000000c1",
        status: scope === "all" ? "awaiting_platform" : "queued",
      });
    }
    return json(route, 200, { items: opts.requests ?? [] });
  });
  await page.route(/\/v1\/admin\/people\?/, (route) => json(route, 200, { items: opts.people ?? [BOB] }));
  return posted;
}

test.describe("erasure page", () => {
  // ADM-016, RET-012
  test("a member is told to ask an administrator", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await mockApi(page);
    await page.goto("/o/acme/admin/erasure");
    await expect(page.getByText("You need administrator access")).toBeVisible();
    await expect(page.getByRole("heading", { name: "Erasure" })).toHaveCount(0);
  });

  // ADM-016, RET-012
  test("the pending table shows the person and the due date, and Run now asks for confirmation first", async ({
    page,
  }) => {
    await mockSession(page, sessionOf("admin"));
    const posted = await mockApi(page);
    await page.goto("/o/acme/admin/erasure");
    const row = page.getByRole("row", { name: /Bob Builder/ });
    await expect(row).toContainText("2026-11-01");
    await expect(row).toContainText("2026-12-01");
    await row.getByRole("button", { name: "Run now" }).click();
    expect(posted).toHaveLength(0);
    await expect(page.getByText("Revoke the credentials of Bob Builder?")).toBeVisible();
    await page.getByRole("button", { name: "Cancel" }).click();
    expect(posted).toHaveLength(0);
    await row.getByRole("button", { name: "Run now" }).click();
    await page.getByRole("button", { name: "Confirm" }).click();
    await expect.poll(() => posted.length).toBe(1);
    expect(posted[0]?.body).toEqual({ person_id: BOB.person_id, mode: "leaver" });
    expect(posted[0]?.csrf).toBe("gitai-web");
    expect(posted[0]?.org).toBe("acme");
  });

  // RET-012
  test("a person with no due date shows Never", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await mockApi(page, { pending: [{ ...PENDING, due_at: null }] });
    await page.goto("/o/acme/admin/erasure");
    await expect(page.getByRole("row", { name: /Bob Builder/ })).toContainText("Never");
  });

  // RET-005, ADM-016
  test("the submit button stays disabled until the person's email is typed", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    const posted = await mockApi(page, { pending: [] });
    await page.goto("/o/acme/admin/erasure");
    await expect(page.getByText("Nobody is waiting.")).toBeVisible();
    await page.getByLabel("Find a person").fill("bob");
    await page.getByRole("button", { name: "Search" }).click();
    await page.getByRole("button", { name: /Bob Builder/ }).click();
    await expect(page.getByText("Leaver: revoke credentials only")).toBeVisible();
    await page.getByLabel(/Erasure: delete or pseudonymise/).check();
    const submit = page.getByRole("button", { name: "Erase this person" });
    await expect(submit).toBeDisabled();
    const confirm = page.getByLabel("Type bob@acme.test to confirm");
    await confirm.fill("bob@acme");
    await expect(submit).toBeDisabled();
    await confirm.fill("bob@acme.test");
    await expect(submit).toBeEnabled();
    await submit.click();
    await expect.poll(() => posted.length).toBe(1);
    expect(posted[0]?.body).toEqual({ person_id: BOB.person_id, mode: "erasure", scope: "org" });
    await expect(page.getByText("The request is queued.")).toBeVisible();
  });

  // RET-005
  test("a deployment-wide erasure says it waits for a platform administrator", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    const posted = await mockApi(page, { pending: [] });
    await page.goto("/o/acme/admin/erasure");
    await page.getByLabel("Find a person").fill("bob");
    await page.getByRole("button", { name: "Search" }).click();
    await page.getByRole("button", { name: /Bob Builder/ }).click();
    await page.getByLabel(/Erasure: delete or pseudonymise/).check();
    await page.getByLabel(/Erase in every org/).check();
    await page.getByLabel("Type bob@acme.test to confirm").fill("BOB@acme.test");
    await page.getByRole("button", { name: "Erase this person" }).click();
    await expect.poll(() => posted.length).toBe(1);
    expect(field(posted[0]?.body, "scope")).toBe("all");
    await expect(
      page.getByText("The request waits for a platform administrator to approve it."),
    ).toBeVisible();
  });

  // RET-006
  test("past requests list their status and open the report", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await mockApi(page, {
      pending: [],
      requests: [
        {
          id: "0190d3f2-0000-7000-8000-0000000000d1",
          person_id: BOB.person_id,
          mode: "erasure",
          status: "done",
          trigger: "admin",
          created_at: "2026-11-20T10:00:00.000Z",
          completed_at: "2026-11-20T10:01:00.000Z",
          report: { mode: "erasure", notes_untouched: { note_sessions_referencing_person: 42 } },
        },
        {
          id: "0190d3f2-0000-7000-8000-0000000000d2",
          person_id: BOB.person_id,
          mode: "leaver",
          status: "failed",
          trigger: "auto",
          created_at: "2026-11-19T10:00:00.000Z",
          completed_at: null,
          report: null,
        },
      ],
    });
    await page.goto("/o/acme/admin/erasure");
    const done = page.getByRole("row", { name: /erasure done/ });
    await expect(done).toContainText("Admin");
    await expect(page.getByRole("row", { name: /leaver failed/ })).toContainText("Automatic");
    await done.getByRole("button", { name: "View report" }).click();
    await expect(page.getByLabel("Report")).toContainText("note_sessions_referencing_person");
    await page.getByRole("button", { name: "Hide report" }).click();
    await expect(page.getByLabel("Report")).toHaveCount(0);
  });
});

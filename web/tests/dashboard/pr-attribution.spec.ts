import { expect, test } from "@playwright/test";
import { sessionOf } from "../e2e/helpers";
import { PR_1, fixture, mockDashboard } from "./helpers";

type Detail = {
  sessions: {
    session_key: string;
    agent: string | null;
    model: string | null;
    can_open_transcript: boolean;
  }[];
};

test.describe("PR attribution", () => {
  // DSH-020, PRV-013: a viewer who is not the session owner gets no transcript link and no person names
  test("computes, then shows A/H/U lines with counts and no transcript link for a non-owner", async ({
    page,
  }) => {
    await mockDashboard(page, {
      session: sessionOf("member"),
      attribution: [
        { status: 202, body: { status: "pending" } },
        { status: 200, body: fixture("attribution.json") },
      ],
    });
    // the non-owner: no session may be opened
    await page.route(/\/v1\/prs\/[^/?]+$/, async (route) => {
      const d = fixture<Detail>("pr-detail.json");
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          ...d,
          sessions: d.sessions.map((s) => ({ ...s, can_open_transcript: false })),
        }),
      });
    });
    await page.goto(`/o/acme/prs/${PR_1}`);
    await expect(page.getByText("Computing…")).toBeVisible();
    await expect(page.getByTestId("attribution")).toBeVisible();
    await expect(page.getByTestId("attribution-counts")).toContainText("AI 4, Human 1, Untracked 1");
    await expect(page.getByTestId("tile-M01")).toContainText("60%");
    await expect(page.getByTestId("tile-M01")).toContainText("Coverage 90%");

    await page.getByText("src/a.ts").click();
    const ai = page.locator('[data-kind="ai"]').first();
    await expect(ai).toContainText("A");
    await expect(ai).toContainText("1-3");
    await expect(ai).toHaveAttribute("title", "claude, opus");
    await expect(page.locator('[data-kind="human"]').first()).toContainText("H");
    await page.getByText("src/b.ts").click();
    await expect(page.locator('[data-kind="untracked"]').first()).toContainText("U");

    await expect(page.getByRole("link", { name: "Transcript" })).toHaveCount(0);
    await expect(page.getByText("Agent not shown")).toBeVisible(); // a hidden session says nothing about its owner
    expect(await page.locator("main").innerText()).not.toMatch(/author|display_name/i);
  });

  // DSH-020: the owner gets a link to the session
  test("links the owner's session to its transcript", async ({ page }) => {
    await mockDashboard(page, { session: sessionOf("member") });
    await page.goto(`/o/acme/prs/${PR_1}`);
    await expect(page.getByTestId("attribution")).toBeVisible();
    await page.getByText("src/a.ts").click();
    const links = page.getByRole("link", { name: "Transcript" });
    await expect(links.first()).toHaveAttribute("href", "/o/acme/sessions/K1");
    for (const href of await links.evaluateAll((els) => els.map((e) => e.getAttribute("href")))) {
      expect(href).toBe("/o/acme/sessions/K1"); // K2 is not openable
    }
  });

  // DSH-030: the cost section, with a PR's cost
  test("shows the PR cost as API-equivalent cost", async ({ page }) => {
    await mockDashboard(page, { session: sessionOf("member") });
    await page.goto(`/o/acme/prs/${PR_1}`);
    const cost = page.getByRole("region", { name: "Cost" });
    await expect(cost.getByTestId("tile-M35").first()).toContainText("1.25");
    await expect(cost.getByRole("heading", { name: "API-equivalent cost" })).toBeVisible();
  });

  // T36F1: another person's PR has no cost: shown as not available, never zero
  test("shows a PR without cost as not available", async ({ page }) => {
    const body = { ...fixture<object>("attribution.json"), cost: null };
    await mockDashboard(page, { session: sessionOf("member"), attribution: [{ status: 200, body }] });
    await page.goto(`/o/acme/prs/${PR_1}`);
    await expect(page.getByText("Cost is not available for this pull request.")).toBeVisible();
    await expect(page.getByRole("region", { name: "Cost" })).not.toContainText("$0");
  });

  // DSH-020: a render that does not finish in time says so
  test("a truncated attribution lists no lines and never shows zero counts", async ({ page }) => {
    // the api lists the files with `lines: []` when truncated (pr_attribution_render.ts), so no counts exist
    const body = {
      ...fixture<object>("attribution.json"),
      truncated: true,
      files: [{ path: "src/a.ts", lines: [] }],
    };
    await mockDashboard(page, { session: sessionOf("member"), attribution: [{ status: 200, body }] });
    await page.goto(`/o/acme/prs/${PR_1}`);
    await expect(page.getByText("line counts are not available")).toBeVisible();
    await expect(page.getByTestId("attribution-counts")).toHaveCount(0);
    await expect(page.getByText("AI 0, Human 0, Untracked 0")).toHaveCount(0);
    await expect(page.locator('[data-kind="ai"]')).toHaveCount(0);
  });

  // DSH-020, T36F1: an agent or model the api withholds reads "not shown", not "unknown"
  test("a null agent or model reads not shown", async ({ page }) => {
    const base = fixture<{ files: { path: string; lines: object[] }[] }>("attribution.json");
    const body = {
      ...base,
      files: [
        {
          path: "src/n.ts",
          lines: [{ line: 1, kind: "ai", session_key: "K2", agent: null, model: null }],
        },
      ],
    };
    await mockDashboard(page, { session: sessionOf("member"), attribution: [{ status: 200, body }] });
    await page.goto(`/o/acme/prs/${PR_1}`);
    await page.getByText("src/n.ts").click();
    await expect(page.locator('[data-kind="ai"]').first()).toHaveAttribute(
      "title",
      "agent not shown, model not shown",
    );
  });
});

import { expect, test } from "@playwright/test";
import { sessionOf } from "../e2e/helpers";
import { TEAM_X, TEAM_Y, expectedMeasures, hasFilter, mockDashboard } from "./helpers";

test.describe("team pages", () => {
  // DSH-014: team X includes its sub-team Y. The scope member only accepts `contains` with one team id for a caller
  // who cannot see everyone (T35, cube.js), so the request carries `contains` (the task text says `equals`; T35 wins).
  test("the Cube request for X carries scope_team_id contains [X] and shows the X+Y totals", async ({
    page,
  }) => {
    const seen = await mockDashboard(page, {
      session: sessionOf("member"),
      measures: { ...expectedMeasures(), "Commits.ai_share_landed": 0.4 },
    });
    await page.goto(`/o/acme/teams/${TEAM_X}`);
    await expect(page.getByTestId("tile-M01")).toContainText("40%");
    const commits = seen.queries.filter((q) => (q.measures ?? []).includes("Commits.ai_share_landed"));
    expect(commits.length).toBeGreaterThan(0);
    for (const q of commits) {
      expect(hasFilter(q, "Commits.scope_team_id", "contains", [TEAM_X])).toBe(true);
      expect(hasFilter(q, "Commits.scope_team_id", "equals", [TEAM_X])).toBe(false);
    }
    // the cubes without a scope member filter by the effective team
    const funnel = seen.queries.find((q) => (q.measures ?? []).includes("Funnel.edit_acceptance"));
    expect(hasFilter(funnel ?? {}, "Funnel.effective_team_id", "equals", [TEAM_X])).toBe(true);
    await expect(page.getByRole("heading", { name: "Platform", exact: true })).toBeVisible();
  });

  // PRV-009: a team under the minimum size is shown as part of its parent
  test("a team reported as part of its parent redirects to the parent with a note", async ({ page }) => {
    await mockDashboard(page, { session: sessionOf("member"), measures: expectedMeasures() });
    await page.goto(`/o/acme/teams/${TEAM_Y}`);
    await expect(page).toHaveURL(new RegExp(`/o/acme/teams/${TEAM_X}`));
    await expect(
      page.getByText("Teams under the minimum size are shown as part of their parent team."),
    ).toBeVisible();
  });
});

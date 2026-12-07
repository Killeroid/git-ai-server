import { expect, test } from "@playwright/test";
import { sessionOf } from "../e2e/helpers";
import { PR_1, REPO_1, TEAM_X, expectedMeasures, mockDashboard, type CubeRow } from "./helpers";
import type { CubeQuery } from "../../src/lib/metrics";

const PAGES = [
  "/o/acme",
  `/o/acme/teams/${TEAM_X}`,
  "/o/acme/repos",
  `/o/acme/repos/${REPO_1}`,
  "/o/acme/prs",
  `/o/acme/prs/${PR_1}`,
  "/o/acme/me",
  "/o/acme/sessions/K1",
];

const people = (q: CubeQuery): CubeRow[] | undefined =>
  (q.dimensions ?? []).includes("Commits.author_person_id")
    ? [{ "Commits.author_person_id": "P1", "Commits.landed_ai_lines": "10" }]
    : undefined;

test.describe("no per-person UI (PRV-008)", () => {
  for (const role of ["member", "manager"] as const) {
    // PRV-008: a member, or a manager with per_person_views off, sees no selector and no person column on any page
    test(`a ${role} with the flag off sees no person selector on any page`, async ({ page }) => {
      await mockDashboard(page, {
        session: sessionOf(role, {}, { can_view_people: false, per_person_views: false }),
        measures: expectedMeasures(),
        cubeRows: people,
      });
      for (const path of PAGES) {
        await page.goto(path);
        await expect(page.getByRole("link", { name: "Repos", exact: true })).toBeVisible(); // the shell is up
        await expect(page.locator('[aria-busy="true"]')).toHaveCount(0); // everything on the page has loaded
        await expect(page.getByTestId("person-filter")).toHaveCount(0);
        await expect(page.getByTestId("person-picker")).toHaveCount(0);
        await expect(page.getByRole("columnheader", { name: /person|author/i })).toHaveCount(0);
      }
    });

    // PRV-008: a `?person=` parameter is ignored with a notice and never reaches Cube
    test(`a ${role}: ?person=P1 is ignored with a notice`, async ({ page }) => {
      const seen = await mockDashboard(page, {
        session: sessionOf(role, {}, { can_view_people: false, per_person_views: false }),
        measures: expectedMeasures(),
      });
      await page.goto(`/o/acme/teams/${TEAM_X}?person=P1`);
      await expect(page.getByText("Per-person views are not available")).toBeVisible();
      await expect(page.getByTestId("tile-M01")).toContainText("52.6%");
      expect(JSON.stringify(seen.queries)).not.toContain("P1");
      expect(JSON.stringify(seen.queries)).not.toContain("author_person_id");
    });
  }

  // PRV-008: an org admin sees the selector with the flag off
  test("an org admin with the flag off sees the person selector", async ({ page }) => {
    await mockDashboard(page, {
      session: sessionOf("admin", {}, { per_person_views: false }),
      measures: expectedMeasures(),
      cubeRows: people,
    });
    await page.goto(`/o/acme/teams/${TEAM_X}`);
    await expect(page.getByTestId("person-filter")).toBeVisible();
    await expect(page.getByTestId("person-filter").getByRole("option", { name: "Pat One" })).toHaveCount(1);
    await page.goto(`/o/acme/repos/${REPO_1}`);
    await expect(page.getByTestId("person-filter")).toBeVisible();
  });
});

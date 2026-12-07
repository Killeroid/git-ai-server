import { expect, test } from "@playwright/test";
import { sessionOf } from "../e2e/helpers";
import { PR_1, REPO_1, TEAM_X, expectedMeasures, mockDashboard } from "./helpers";

const PAGES: [string, string][] = [
  ["overview", "/o/acme"],
  ["team", `/o/acme/teams/${TEAM_X}`],
  ["repos", "/o/acme/repos"],
  ["repo", `/o/acme/repos/${REPO_1}`],
  ["prs", "/o/acme/prs"],
  ["pr", `/o/acme/prs/${PR_1}`],
  ["me", "/o/acme/me"],
  ["session", "/o/acme/sessions/K1"],
];

test.use({ viewport: { width: 400, height: 800 } });

test.describe("400 px width", () => {
  for (const [name, path] of PAGES) {
    // accessibility: no page scrolls sideways (tables scroll inside their own box)
    test(`${name} does not scroll horizontally`, async ({ page }) => {
      await mockDashboard(page, { session: sessionOf("admin"), measures: expectedMeasures() });
      await page.goto(path);
      await expect(page.locator('[aria-busy="true"]')).toHaveCount(0); // everything on the page has loaded
      await expect(page.getByRole("heading", { level: 1 }).first()).toBeVisible();
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow).toBeLessThanOrEqual(0);
    });
  }
});

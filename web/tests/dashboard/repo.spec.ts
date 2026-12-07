import { expect, test } from "@playwright/test";
import { sessionOf } from "../e2e/helpers";
import { PR_1, REPO_1, expectedMeasures, hasFilter, mockDashboard, type CubeRow } from "./helpers";

test.describe("repository pages", () => {
  // DSH-015, PRD-011
  test("shows M01 with M03, the PR table, and Production signal not configured", async ({ page }) => {
    const seen = await mockDashboard(page, {
      session: sessionOf("member"),
      measures: expectedMeasures(),
      cubeRows: (q): CubeRow[] | undefined => {
        if ((q.dimensions ?? []).includes("PullRequests.pr_id")) {
          return [
            {
              "PullRequests.pr_id": PR_1,
              "PullRequests.merge_method": "squash",
              "PullRequests.ai_share_band": "25–75%",
            },
          ];
        }
        if ((q.measures ?? []).includes("Delivery.lead_time_to_production_p50")) {
          return [{ "Delivery.production_configured": 0, "Delivery.lead_time_to_production_p50": null }];
        }
        return undefined;
      },
    });
    await page.goto(`/o/acme/repos/${REPO_1}`);
    await expect(page.getByRole("heading", { name: "acme/alpha" })).toBeVisible();
    await expect(page.getByTestId("tile-M01")).toContainText("52.6%");
    await expect(page.getByTestId("tile-M01")).toContainText("Coverage 75%");
    await expect(page.getByTestId("tile-M27")).toContainText("Production signal not configured");

    const table = page.getByRole("table", { name: "Pull requests" });
    await expect(table.getByRole("row")).toHaveCount(4); // header and 3 PRs
    await expect(table.getByRole("link", { name: "Add the importer" })).toHaveAttribute(
      "href",
      `/o/acme/prs/${PR_1}`,
    );
    await expect(table).toContainText("squash");
    await expect(table).toContainText("60% (25–75%)");

    const commits = seen.queries.find((q) => (q.measures ?? []).includes("Commits.ai_share_landed"));
    expect(hasFilter(commits ?? {}, "Commits.repo_id", "equals", [REPO_1])).toBe(true);
    const funnel = seen.queries.find((q) => (q.measures ?? []).includes("Funnel.edit_acceptance"));
    expect(hasFilter(funnel ?? {}, "Funnel.repo_url", "equals", ["github.com/acme/alpha"])).toBe(true);
  });

  // DSH-015: Cost and Sessions have no repo dimension, so a repo page must not show their org-wide figures
  test("a repo page shows no org-wide M30, cost table or M40", async ({ page }) => {
    const seen = await mockDashboard(page, { session: sessionOf("member"), measures: expectedMeasures() });
    await page.goto(`/o/acme/repos/${REPO_1}`);
    await expect(page.getByTestId("tile-M01")).toBeVisible();
    await expect(page.getByTestId("tile-M36")).toBeVisible();
    await expect(page.locator('[aria-busy="true"]')).toHaveCount(0);
    await expect(page.getByTestId("tile-M30")).toHaveCount(0);
    await expect(page.getByTestId("tile-M40")).toHaveCount(0);
    await expect(page.getByRole("table", { name: "API-equivalent cost by tool and model" })).toHaveCount(0);
    const members = seen.queries.flatMap((q) => q.measures ?? []);
    expect(members.some((m) => m.startsWith("Cost.") || m.startsWith("Sessions."))).toBe(false);
  });

  // DSH-015: the repository list
  test("the repository list joins M01, M03 and the merged PR count", async ({ page }) => {
    await mockDashboard(page, {
      session: sessionOf("member"),
      cubeRows: (q): CubeRow[] | undefined =>
        (q.dimensions ?? []).includes("Commits.repo_id")
          ? [
              {
                "Commits.repo_id": REPO_1,
                "Commits.ai_share_landed": "0.5",
                "Commits.coverage_commits": "0.9",
              },
            ]
          : undefined,
    });
    await page.goto("/o/acme/repos");
    const table = page.getByRole("table", { name: "Repositories" });
    await expect(table).toContainText("acme/alpha");
    await expect(table).toContainText("50%");
    await expect(table).toContainText("Coverage 90%");
    await expect(table.getByRole("row")).toHaveCount(3);
  });
});

import { expect, test } from "@playwright/test";
import { sessionOf } from "../e2e/helpers";
import { mockDashboard } from "./helpers";

test.describe("empty data", () => {
  // DSH-013: tiles read "No data for this period", never 0%
  test("overview tiles read No data for this period", async ({ page }) => {
    await mockDashboard(page, { session: sessionOf("member"), measures: {}, cubeRows: () => [] });
    await page.goto("/o/acme");
    const tile = page.getByTestId("tile-M01");
    await expect(tile).toContainText("No data for this period");
    await expect(tile).not.toContainText("0%");
    await expect(page.getByTestId("tile-M05")).toContainText("No data for this period");
    await expect(page.getByTestId("funnel-stage-0")).toContainText("No data for this period");
    await expect(page.getByTestId("funnel-stage-3")).toContainText("No data for this period");
    await expect(page.getByTestId("tile-M30")).toContainText("No data for this period");
  });
});

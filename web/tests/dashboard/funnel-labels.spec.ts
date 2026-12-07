import { expect, test } from "@playwright/test";
import { sessionOf } from "../e2e/helpers";
import { expectedMeasures, mockDashboard } from "./helpers";

test.describe("funnel labels", () => {
  // DSH-016, FUN-010
  test("stage 1 is gross agent output, never rejected, and M13 shows its coverage", async ({ page }) => {
    await mockDashboard(page, {
      session: sessionOf("member"),
      measures: { ...expectedMeasures(), "Funnel.committed_event_coverage": 0.62 },
    });
    await page.goto("/o/acme");
    const stage1 = page.getByTestId("funnel-stage-1");
    await expect(stage1).toContainText("Gross agent output");
    await expect(stage1).toContainText("includes agent self-rewrites");
    await expect(stage1).toContainText("M12");
    expect(((await stage1.textContent()) ?? "").toLowerCase()).not.toContain("rejected");
    await expect(page.getByTestId("funnel-stage-2")).toContainText("M13 coverage: 62%");
  });
});

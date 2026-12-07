import { expect, test } from "@playwright/test";
import { sessionOf } from "../e2e/helpers";
import { expectedMeasures, mockDashboard } from "./helpers";

test.describe("impact note", () => {
  // MET-045: the sentence sits in the Q1 section
  test("states associations, not causes in the Q1 section", async ({ page }) => {
    await mockDashboard(page, { session: sessionOf("member"), measures: expectedMeasures() });
    await page.goto("/o/acme");
    const q1 = page.getByRole("region", { name: "AI share of shipped code" });
    await expect(
      q1.getByText("These figures show associations, not causes.", { exact: false }),
    ).toBeVisible();
    await expect(q1.getByText("comparisons are matched where noted.", { exact: false })).toBeVisible();
  });
});

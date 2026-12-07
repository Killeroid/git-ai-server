import { expect, test } from "@playwright/test";
import { readFileSync } from "node:fs";
import { sessionOf } from "../e2e/helpers";
import { PR_1, mockDashboard } from "./helpers";

test.describe("PR list", () => {
  // DSH-029, T36F1: a PR without cost reads "Not available", never zero
  test("lists PRs with cost as API-equivalent cost, null as Not available, and sorts", async ({ page }) => {
    await mockDashboard(page, { session: sessionOf("member") });
    await page.goto("/o/acme/prs");
    const table = page.getByRole("table", { name: "Pull requests" });
    await expect(table.getByRole("row")).toHaveCount(4);
    await expect(table).toContainText("$1.25");
    await expect(table).toContainText("Not available");
    await expect(table.getByRole("columnheader", { name: /API-equivalent cost \(M35\)/ })).toBeVisible();
    await expect(table.getByRole("row").nth(1)).toContainText("Add the importer");
    await table.getByRole("button", { name: /^PR/ }).click(); // ascending by number
    await table.getByRole("button", { name: /^PR/ }).click(); // descending
    await expect(table.getByRole("row").nth(1)).toContainText("Work in progress");
  });

  // DSH-029: the merge method comes from Cube by pr_id; a failing lookup is said, not swallowed
  test("fills the merge method column from Cube and says when it cannot", async ({ page }) => {
    await mockDashboard(page, {
      session: sessionOf("member"),
      cubeRows: (q) =>
        (q.dimensions ?? []).includes("PullRequests.pr_id")
          ? [
              {
                "PullRequests.pr_id": PR_1,
                "PullRequests.merge_method": "squash",
                "PullRequests.ai_share_band": "25–75%",
              },
            ]
          : undefined,
    });
    await page.goto("/o/acme/prs");
    const table = page.getByRole("table", { name: "Pull requests" });
    await expect(table).toContainText("squash");
    await expect(table).toContainText("60% (25–75%)");
    await expect(table.getByRole("columnheader", { name: /Coverage \(M03\)/ })).toBeVisible();
    await expect(table).toContainText("Not available in the list");
  });

  test("shows a notice when the merge method lookup fails", async ({ page }) => {
    await mockDashboard(page, { session: sessionOf("member") });
    await page.route("**/v1/cube/load", (route) =>
      route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "internal", message: "cube down" } }),
      }),
    );
    await page.goto("/o/acme/prs");
    await expect(page.getByRole("table", { name: "Pull requests" })).toBeVisible();
    await expect(page.getByText("Merge method and AI band could not be loaded")).toBeVisible();
  });

  // DSH-031: Download CSV holds what the table holds
  test("downloads the table as CSV", async ({ page }) => {
    await mockDashboard(page, { session: sessionOf("member") });
    await page.goto("/o/acme/prs");
    await expect(page.getByRole("table", { name: "Pull requests" })).toBeVisible();
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "Download CSV" }).click();
    const file = await download;
    expect(file.suggestedFilename()).toBe("pull-requests.csv");
    const path = await file.path();
    const lines = readFileSync(path, "utf8").split("\r\n");
    expect(lines[0]).toContain("API-equivalent cost (M35)");
    expect(lines).toHaveLength(4);
    expect(lines[1]).toContain("Add the importer");
    expect(lines[2]).toContain("Fix the parser"); // null cost is an empty cell, not 0
  });
});

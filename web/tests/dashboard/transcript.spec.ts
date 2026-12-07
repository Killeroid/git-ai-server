import { expect, test } from "@playwright/test";
import { sessionOf } from "../e2e/helpers";
import { mockDashboard } from "./helpers";

test.describe("session transcript", () => {
  // DSH-021
  test("shows the events in order, collapses tools, and marks excluded content", async ({ page }) => {
    await mockDashboard(page, { session: sessionOf("member") });
    await page.goto("/o/acme/sessions/K1");
    await expect(page.getByText("Add an importer")).toBeVisible();
    const kinds = await page
      .locator("[data-kind]")
      .evaluateAll((els) => els.map((e) => e.getAttribute("data-kind")));
    expect(kinds).toEqual(["user", "assistant", "tool_call", "tool_result", "excluded"]);
    await expect(page.getByText("I will add it.")).toBeVisible();
    await expect(page.getByText("Tool call: Edit src/a.ts")).toBeVisible();
    // the tool result is collapsed until opened
    await expect(page.getByText("edited", { exact: true })).toBeHidden();
    await page.getByText("Tool result").click();
    await expect(page.getByText("edited", { exact: true })).toBeVisible();
    await expect(page.getByText("Content not stored for this repository")).toBeVisible();
  });

  // DSH-021: user P2 on P1's session
  test("says who may read it on a 403", async ({ page }) => {
    await mockDashboard(page, {
      session: sessionOf("member"),
      transcript: { status: 403, body: { error: { code: "forbidden", message: "no" } } },
    });
    await page.goto("/o/acme/sessions/K1");
    await expect(
      page.getByText("Only the session owner and administrators can read this transcript."),
    ).toBeVisible();
  });
});

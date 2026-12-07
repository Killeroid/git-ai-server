import { expect, test } from "@playwright/test";
import { field, mockSession, sessionOf } from "../e2e/helpers";
import { mockAdminApi, newState } from "./helpers";

// PRV-009, 09 section 10 G30 item 2: lowering min_team_size asks for confirmation, raising does not. The api is mocked.

test.describe("min_team_size", () => {
  // PRV-009
  test("lowering asks first, raising saves at once, and the saved value is what the api returns", async ({
    page,
  }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/settings");
    const card = page.getByRole("region", { name: "Minimum team size" });
    const size = card.getByLabel("Minimum team size");
    await expect(size).toHaveValue("5");

    // 5 to 3: the dialog says smaller teams become visible, and nothing is saved until Confirm
    await size.fill("3");
    await card.getByRole("button", { name: "Save" }).click();
    const dialog = card.getByRole("dialog");
    await expect(dialog).toContainText("teams of 3 or more people become visible on their own");
    expect(state.sent.filter((s) => s.method === "PUT")).toHaveLength(0);
    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect(state.sent.filter((s) => s.method === "PUT")).toHaveLength(0);
    await card.getByRole("button", { name: "Save" }).click();
    await card.getByRole("dialog").getByRole("button", { name: "Confirm" }).click();
    await expect.poll(() => state.sent.filter((s) => s.method === "PUT").length).toBe(1);
    await expect(card.getByText("Saved.")).toBeVisible();
    const first = state.sent.find((s) => s.method === "PUT");
    expect(first?.path).toBe("/v1/admin/settings/min_team_size");
    expect(field(first?.body, "value")).toBe(3);
    expect(first?.csrf).toBe("gitai-web");
    expect(first?.org).toBe("acme");
    expect(
      await page.evaluate(() => fetch("/v1/admin/settings/min_team_size").then((r) => r.json())),
    ).toMatchObject({
      key: "min_team_size",
      value: 3,
    });

    // 3 to 7: no dialog
    await expect(size).toHaveValue("3");
    await size.fill("7");
    await card.getByRole("button", { name: "Save" }).click();
    await expect.poll(() => state.sent.filter((s) => s.method === "PUT").length).toBe(2);
    await expect(card.getByRole("dialog")).toHaveCount(0);
    expect(
      await page.evaluate(() => fetch("/v1/admin/settings/min_team_size").then((r) => r.json())),
    ).toMatchObject({
      value: 7,
    });
  });

  // PRV-009: a value the api refuses is shown and not treated as saved
  test("an invalid number is refused in the page", async ({ page }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/settings");
    const card = page.getByRole("region", { name: "Minimum team size" });
    await card.getByLabel("Minimum team size").fill("0");
    await card.getByRole("button", { name: "Save" }).click();
    await expect(card.getByRole("alert")).toContainText("enter a whole number from 1");
    expect(state.sent).toHaveLength(0);
  });

  // ADM-002 (G34 item 9): a locked key is disabled; a key set by the org can be reset to the deployment default
  test("a locked setting is disabled and an org value can be reset", async ({ page }) => {
    const state = newState({ locked: new Set(["untracked_grace_hours"]), sources: { min_team_size: "org" } });
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/settings");
    const locked = page.getByRole("region", { name: "Untracked grace (hours)" });
    await expect(locked).toContainText("Locked");
    await expect(locked.getByRole("button", { name: "Save" })).toBeDisabled();
    const card = page.getByRole("region", { name: "Minimum team size" });
    await card.getByRole("button", { name: "Reset to deployment default" }).click();
    await expect(card.getByText("Reset to the deployment default.")).toBeVisible();
    expect(state.sent.map((s) => s.method)).toContain("DELETE");
  });
});

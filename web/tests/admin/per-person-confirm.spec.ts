import { expect, test } from "@playwright/test";
import { field, mockSession, sessionOf } from "../e2e/helpers";
import { mockAdminApi, newState } from "./helpers";

// PRV-002, D22: per-person views need the D22 confirmation and the word ENABLE. The api is mocked.

const D22 =
  "Turn on per-person views for managers only after HR, legal and works-council sign-off (D22). Org admins already see person-level data, audit-logged.";

test.describe("per-person views", () => {
  // PRV-002
  test("the dialog shows the D22 sentence and Save stays disabled until ENABLE is typed", async ({
    page,
  }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/settings");
    const card = page.getByRole("region", { name: "Per-person views for managers" });
    await card.getByRole("button", { name: "Turn on" }).click();
    const dialog = card.getByRole("dialog");
    await expect(dialog).toContainText(D22);
    const save = dialog.getByRole("button", { name: "Enable per-person views" });
    await expect(save).toBeDisabled();
    const typed = dialog.getByLabel("Type ENABLE to confirm");
    await typed.fill("enable");
    await expect(save).toBeDisabled();
    await typed.fill("ENABLE");
    await expect(save).toBeEnabled();
    expect(state.sent).toHaveLength(0);
    await save.click();
    await expect.poll(() => state.sent.filter((s) => s.method === "PUT").length).toBe(1);
    const put = state.sent.find((s) => s.method === "PUT");
    expect(put?.path).toBe("/v1/admin/settings/per_person_views");
    expect(field(put?.body, "value")).toBe(true);
    await expect(card.getByText("Currently on.")).toBeVisible();
  });

  // PRV-002: Cancel changes nothing; turning it off needs no dialog
  test("Cancel sends nothing and turning the flag off needs no confirmation", async ({ page }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/settings");
    const card = page.getByRole("region", { name: "Per-person views for managers" });
    await card.getByRole("button", { name: "Turn on" }).click();
    await card.getByRole("dialog").getByRole("button", { name: "Cancel" }).click();
    await expect(card.getByRole("dialog")).toHaveCount(0);
    expect(state.sent).toHaveLength(0);

    state.settings.per_person_views = true;
    await page.reload();
    const again = page.getByRole("region", { name: "Per-person views for managers" });
    await again.getByRole("button", { name: "Turn off" }).click();
    await expect.poll(() => state.sent.filter((s) => s.method === "PUT").length).toBe(1);
    await expect(again.getByRole("dialog")).toHaveCount(0);
    expect(field(state.sent[0]?.body, "value")).toBe(false);
  });
});

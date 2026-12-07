import { expect, test } from "@playwright/test";
import { field, mockSession, sessionOf } from "../e2e/helpers";
import { mockAdminApi, newState } from "./helpers";

// ADM1 item 1 (RET-012): transcript retention is "keep forever" by default; a finite value is confirmed with the dry-run
// count of the next purge, "keep forever" saves at once. The api is mocked.

test.describe("transcript retention", () => {
  test("default is keep forever, a number needs the confirmation with the count, forever saves at once", async ({
    page,
  }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/settings");
    const card = page.getByRole("region", { name: "Keep transcripts (days)" });
    await expect(card.getByRole("radio", { name: "Keep forever" })).toBeChecked();
    await expect(card).toContainText("cannot be undone");

    await card.getByRole("radio", { name: "Delete transcripts older than a number of days" }).check();
    await card.getByLabel("Keep transcripts (days)").fill("180");
    await card.getByRole("button", { name: "Save" }).click();
    const dialog = card.getByRole("dialog");
    await expect(dialog).toContainText("1,234 transcript events");
    await expect(dialog).toContainText("older than 180 days");
    expect(state.sent.filter((s) => s.method === "PUT")).toHaveLength(0);

    await dialog.getByRole("button", { name: "Cancel" }).click();
    expect(state.sent.filter((s) => s.method === "PUT")).toHaveLength(0);

    await card.getByRole("button", { name: "Save" }).click();
    await card.getByRole("dialog").getByRole("button", { name: "Delete after 180 days" }).click();
    await expect.poll(() => state.sent.filter((s) => s.method === "PUT").length).toBe(1);
    const put = state.sent.find((s) => s.method === "PUT");
    expect(put?.path).toBe("/v1/admin/settings/retention_days.transcripts");
    expect(field(put?.body, "value")).toBe(180);

    await card.getByRole("radio", { name: "Keep forever" }).check();
    await card.getByRole("button", { name: "Save" }).click();
    await expect.poll(() => state.sent.filter((s) => s.method === "PUT").length).toBe(2);
    expect(field(state.sent.filter((s) => s.method === "PUT")[1]?.body, "value")).toBeNull();
    await expect(card.getByRole("dialog")).toHaveCount(0);
  });

  test("the sign-in switch is a plain switch that saves false", async ({ page }) => {
    const state = newState();
    await mockSession(page, sessionOf("admin"));
    await mockAdminApi(page, state);
    await page.goto("/o/acme/admin/settings");
    const card = page.getByRole("region", { name: "Sign-in with an emailed code" });
    await expect(card).toContainText("Currently on");
    await card.getByRole("button", { name: "Turn off" }).click();
    await expect.poll(() => state.sent.filter((s) => s.method === "PUT").length).toBe(1);
    const put = state.sent.find((s) => s.method === "PUT");
    expect(put?.path).toBe("/v1/admin/settings/auth.email_code_enabled");
    expect(field(put?.body, "value")).toBe(false);
  });
});

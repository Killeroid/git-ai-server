import { expect, test, type Page } from "@playwright/test";
import { mockSession, sessionOf } from "./helpers";

const PAGES = ["/o/acme/", "/o/acme/repos", "/settings/api-keys"];

async function expectNoPicker(page: Page): Promise<void> {
  await expect(page.getByRole("link", { name: "Repos", exact: true })).toBeVisible(); // the shell has rendered
  await expect(page.getByTestId("person-picker")).toHaveCount(0);
  await expect(page.getByText("Person", { exact: true })).toHaveCount(0);
}

test.describe("no person picker (PRV-008)", () => {
  for (const role of ["member", "manager"] as const) {
    // PRV-008
    test(`a ${role} with per_person_views off sees no person picker`, async ({ page }) => {
      await mockSession(page, sessionOf(role, {}, { can_view_people: false, per_person_views: false }));
      for (const path of PAGES) {
        await page.goto(path);
        await expectNoPicker(page);
      }
    });
  }

  // PRV-008 (managers with the flag on may see people: can_view_people is the only switch)
  test("a manager with can_view_people sees the picker", async ({ page }) => {
    await mockSession(page, sessionOf("manager", {}, { can_view_people: true, per_person_views: true }));
    await page.goto("/o/acme/");
    await expect(page.getByTestId("person-picker")).toBeVisible();
  });

  // PRV-008
  test("an org admin sees the person picker", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await page.goto("/o/acme/");
    await expect(page.getByTestId("person-picker")).toBeVisible();
  });
});

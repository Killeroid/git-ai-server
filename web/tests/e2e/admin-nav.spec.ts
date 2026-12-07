import { expect, test } from "@playwright/test";
import { json, mockSession, sessionOf } from "./helpers";

test.describe("navigation", () => {
  // IDN-034
  test("the Admin link is visible for an org admin and hidden for a member", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await page.goto("/o/acme/");
    await expect(page.getByRole("link", { name: "Admin", exact: true })).toBeVisible();
    await page.unroute("**/v1/session");
    await mockSession(page, sessionOf("member"));
    await page.reload();
    await expect(page.getByRole("link", { name: "Repos", exact: true })).toBeVisible();
    await expect(page.getByRole("link", { name: "Admin", exact: true })).toHaveCount(0);
  });

  // IDN-034
  test("a member opening an admin page sees the administrator message", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await page.goto("/o/acme/admin");
    await expect(page.getByText("You need administrator access")).toBeVisible();
  });

  // IDN-034
  test("an admin opening an admin page sees the page", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await page.goto("/o/acme/admin");
    await expect(page.getByRole("heading", { name: "Admin" })).toBeVisible();
    await expect(page.getByText("You need administrator access")).toHaveCount(0);
  });

  // IDN-034 (the platform link needs a platform role)
  test("the Platform link follows platform_roles", async ({ page }) => {
    await mockSession(page, sessionOf("member", { platform_roles: ["operator"] }));
    await page.goto("/o/acme/");
    await expect(page.getByRole("link", { name: "Platform", exact: true })).toBeVisible();
    await page.goto("/platform");
    await expect(page.getByRole("heading", { name: "Platform", exact: true })).toBeVisible();
  });

  // IDN-034
  test("a person without a platform role is refused on /platform", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await page.goto("/platform");
    await expect(page.getByText("You need platform access")).toBeVisible();
  });

  // IDN-008 (sign out posts /auth/logout without an org header and lands on /login)
  test("the account menu signs out", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    let orgHeader: string | undefined = "unset";
    let csrf: string | undefined;
    await page.route("**/auth/logout", (route) => {
      orgHeader = route.request().headers()["x-gitai-org"];
      csrf = route.request().headers()["x-requested-with"];
      return json(route, 204, null);
    });
    await page.goto("/o/acme/");
    await page.getByRole("button", { name: "Account" }).click();
    await expect(page.getByRole("link", { name: "API keys" })).toBeVisible();
    await expect(page.getByRole("link", { name: "Install" })).toBeVisible();
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL("/login");
    expect(orgHeader).toBeUndefined();
    expect(csrf).toBe("gitai-web");
  });
});

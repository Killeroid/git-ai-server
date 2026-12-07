import { expect, test } from "@playwright/test";
import { ACME, GLOBEX, mockSession, sessionOf } from "./helpers";

test.describe("home and me redirects", () => {
  // IDN-036, ORG-015
  test("signed out, /me goes to login with return_to=/me", async ({ page }) => {
    await mockSession(page, null);
    await page.goto("/me");
    await expect(page).toHaveURL("/login?return_to=%2Fme");
  });

  // IDN-036, ORG-015
  test("signed in, /me goes to the home org's me page", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await page.goto("/me");
    await expect(page).toHaveURL("/o/acme/me");
  });

  // IDN-036 (T27: the GitHub link callback returns to /me?github=linked and the query survives the redirect)
  test("the query string survives the /me redirect", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await page.goto("/me?github=linked");
    await expect(page).toHaveURL("/o/acme/me?github=linked");
    await expect(page.getByText("Your GitHub account is connected.")).toBeVisible();
  });

  // ORG-015 (AC 1: erin, home Acme and member of Globex, opens / and lands on /o/acme/; the switcher lists both)
  test("/ goes to the home org and the switcher lists the caller's orgs", async ({ page }) => {
    const erin = sessionOf("member", {
      orgs: [
        { ...ACME, role: "member", is_home: true },
        { ...GLOBEX, role: "member", is_home: false },
      ],
    });
    await mockSession(page, erin);
    await page.goto("/");
    await expect(page).toHaveURL("/o/acme");
    const switcher = page.getByLabel("Organization");
    await expect(switcher.locator("option")).toHaveText(["Acme", "Globex"]);
  });
});

import { expect, test } from "@playwright/test";
import type { SessionInfo } from "../../src/lib/types";
import { json, mockSession, sessionOf } from "./helpers";

const PENDING: Partial<SessionInfo> = { pending: true, home_org_slug: null, orgs: [], org: null };

test.describe("pending people", () => {
  // ORG-020
  test("a pending session visiting an org page lands on /pending", async ({ page }) => {
    await mockSession(page, sessionOf("member", PENDING));
    await page.goto("/o/acme/");
    await expect(page).toHaveURL("/pending");
    await expect(page.getByText("is waiting for an administrator")).toBeVisible();
  });

  // ORG-020 (a pending person can still sign out)
  test("the waiting page offers sign out", async ({ page }) => {
    await mockSession(page, sessionOf("member", PENDING));
    await page.route("**/auth/logout", (route) => json(route, 204, null));
    await page.goto("/pending");
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL("/login");
  });

  // ORG-020 (an approved person leaves the waiting page)
  test("a person who is not pending is sent away from /pending", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await page.goto("/pending");
    await expect(page).toHaveURL("/o/acme");
  });
});

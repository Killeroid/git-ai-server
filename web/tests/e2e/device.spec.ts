import { expect, test } from "@playwright/test";
import { json, mockSession, sessionOf } from "./helpers";

const EXPIRES = "2026-12-03T12:00:00Z";

test.describe("device page", () => {
  // IDN-014
  test("approve sends the CSRF header and then shows Approved", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await page.route("**/v1/device/BCDF-GHJK", (route) =>
      json(route, 200, { user_code: "BCDF-GHJK", status: "pending", expires_at: EXPIRES }),
    );
    let csrf: string | undefined;
    await page.route("**/v1/device/BCDF-GHJK/approve", (route) => {
      csrf = route.request().headers()["x-requested-with"];
      return json(route, 204, null);
    });
    await page.goto("/device?user_code=BCDF-GHJK");
    await expect(page.getByText("Approve sign-in for git-ai on your machine?")).toBeVisible();
    await expect(page.getByTestId("user-code")).toHaveText("BCDF-GHJK");
    await page.getByRole("button", { name: "Approve" }).click();
    await expect(page.getByText("Approved. You can return to your terminal.")).toBeVisible();
    expect(csrf).toBe("gitai-web");
  });

  // IDN-014
  test("deny sends POST deny", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await page.route("**/v1/device/BCDF-GHJK", (route) =>
      json(route, 200, { user_code: "BCDF-GHJK", status: "pending", expires_at: EXPIRES }),
    );
    let denied = false;
    await page.route("**/v1/device/BCDF-GHJK/deny", (route) => {
      denied = true;
      return json(route, 204, null);
    });
    await page.goto("/device?user_code=BCDF-GHJK");
    await page.getByRole("button", { name: "Deny" }).click();
    await expect(page.getByText("This sign-in was denied.")).toBeVisible();
    expect(denied).toBe(true);
  });

  // IDN-014 (AC 3: an unknown or expired code is 404)
  test("an unknown or expired code says so", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await page.route("**/v1/device/ZZZZ-ZZZZ", (route) =>
      json(route, 404, { error: { code: "not_found", message: "no such code" } }),
    );
    await page.goto("/device?user_code=ZZZZ-ZZZZ");
    await expect(
      page.getByText("That code wasn't found or has expired. Run `git-ai login` again."),
    ).toBeVisible();
  });

  // IDN-014 (09 section 10.8 TS24 item 4: 429 rate_limited after repeated wrong codes)
  test("rate limited lookups show a clear message", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await page.route("**/v1/device/BCDF-GHJK", (route) =>
      json(route, 429, { error: { code: "rate_limited", message: "slow down" } }),
    );
    await page.goto("/device?user_code=BCDF-GHJK");
    await expect(page.getByText(/Too many wrong codes/)).toBeVisible();
  });

  // IDN-014 (no code in the URL: type it)
  test("without a code the page asks for one", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await page.route("**/v1/device/BCDF-GHJK", (route) =>
      json(route, 200, { user_code: "BCDF-GHJK", status: "pending", expires_at: EXPIRES }),
    );
    await page.goto("/device");
    await page.getByLabel("Code from your terminal").fill("bcdf-ghjk");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByTestId("user-code")).toHaveText("BCDF-GHJK");
  });

  // ORG-020, IDN-014 (G35 item 7: a pending person may approve a device code)
  test("a pending person stays on the device page", async ({ page }) => {
    await mockSession(page, sessionOf("member", { pending: true, home_org_slug: null, orgs: [], org: null }));
    await page.route("**/v1/device/BCDF-GHJK", (route) =>
      json(route, 200, { user_code: "BCDF-GHJK", status: "pending", expires_at: EXPIRES }),
    );
    await page.goto("/device?user_code=BCDF-GHJK");
    await expect(page.getByTestId("user-code")).toHaveText("BCDF-GHJK");
    await expect(page).toHaveURL("/device?user_code=BCDF-GHJK");
  });

  // IDN-014, DSH-025 (a signed-out visit logs in first and comes back)
  test("signed out: login first, then back to the same device URL", async ({ page }) => {
    await mockSession(page, null);
    await page.goto("/device?user_code=BCDF-GHJK");
    await expect(page).toHaveURL("/login?return_to=%2Fdevice%3Fuser_code%3DBCDF-GHJK");
  });
});

import { expect, test, type Page } from "@playwright/test";
import { json, mockSession, sessionOf } from "./helpers";

// Task file, Rules and edge cases: pages work at 400 px width with no horizontal page scroll (tables scroll inside
// their own container). This is the automated version of the "manual check at 400 px" of the Definition of done.
test.use({ viewport: { width: 400, height: 800 } });

async function expectNoSidewaysScroll(page: Page): Promise<void> {
  const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
  expect(overflow).toBeLessThanOrEqual(0);
}

const KEY = {
  id: "0190d3f2-0000-7000-8000-0000000000c1",
  name: "a-key-with-a-rather-long-name-for-a-narrow-screen",
  key_prefix: "AbCd1234",
  principal_type: "service",
  scopes: ["notes:read", "notes:write", "notes:reconcile", "metrics:write", "logs:write", "cas:write"],
  created_at: "2026-12-01T10:00:00Z",
  expires_at: null,
  last_used_at: null,
  revoked_at: null,
  created_by_active: false,
};

test.describe("400 px width", () => {
  test("login", async ({ page }) => {
    await page.goto("/login");
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test("device", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await page.route("**/v1/device/BCDF-GHJK", (route) =>
      json(route, 200, { user_code: "BCDF-GHJK", status: "pending", expires_at: "2026-12-03T12:00:00Z" }),
    );
    await page.goto("/device?user_code=BCDF-GHJK");
    await expect(page.getByTestId("user-code")).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test("api keys", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    await page.route(/\/v1\/api-keys(\?.*)?$/, (route) => json(route, 200, [KEY]));
    await page.goto("/settings/api-keys");
    await expect(page.getByText("creator left")).toBeVisible();
    await expectNoSidewaysScroll(page);
  });

  test("install", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await page.route("**/v1/install-nonce", (route) =>
      json(route, 201, { nonce: "nonce_AbC-123", expires_at: "2026-12-03T11:00:00Z" }),
    );
    await page.route("**/worker/releases", (route) =>
      json(route, 200, { channels: { latest: { version: "v1.7.7" } } }),
    );
    await page.goto("/install");
    await page.getByRole("button", { name: "Generate install command" }).click();
    await expect(page.getByTestId("install-command")).toBeVisible();
    await expectNoSidewaysScroll(page);
  });
});

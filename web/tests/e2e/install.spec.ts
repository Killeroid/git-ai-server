import { expect, test, type Page } from "@playwright/test";
import { json, mockSession, sessionOf } from "./helpers";

const NONCE = "nonce_AbC-123";

async function mockInstall(page: Page, releases: { status: number; body: unknown }): Promise<void> {
  await mockSession(page, sessionOf("member"));
  await page.route("**/v1/install-nonce", (route) =>
    json(route, 201, { nonce: NONCE, expires_at: "2026-12-03T11:00:00Z" }),
  );
  await page.route("**/worker/releases", (route) => json(route, releases.status, releases.body));
}

test.describe("install page", () => {
  // IDN-021
  test("the generated command has the nonce, the API base and the pinned tag", async ({ page, baseURL }) => {
    await mockInstall(page, { status: 200, body: { channels: { latest: { version: "v1.7.7" } } } });
    await page.goto("/install");
    await page.getByRole("button", { name: "Generate install command" }).click();
    const command = page.getByTestId("install-command");
    await expect(command).toContainText(`INSTALL_NONCE=${NONCE}`);
    await expect(command).toContainText(`API_BASE=${baseURL ?? ""}`);
    await expect(command).toContainText("GIT_AI_RELEASE_TAG=v1.7.7");
    await expect(command).toContainText(`${baseURL ?? ""}/worker/releases/latest/download/install.sh`);
    await expect(page.getByText("valid for 1 hour, single use")).toBeVisible();
    await expect(page.getByText("Or run `git-ai login` after installing.")).toBeVisible();
    await expect(page.getByRole("button", { name: "Copy" })).toBeVisible();
  });

  // IDN-021 (T20-q1, 09 section 10.8 TS24 item 5: the Windows command carries the nonce too)
  test("the Windows command carries the nonce", async ({ page, baseURL }) => {
    await mockInstall(page, { status: 200, body: { channels: { latest: { version: "v1.7.7" } } } });
    await page.goto("/install");
    await page.getByRole("button", { name: "Generate install command" }).click();
    await page.getByRole("radio", { name: "Windows" }).check();
    const command = page.getByTestId("install-command");
    await expect(command).toContainText(`$env:INSTALL_NONCE = '${NONCE}'`);
    await expect(command).toContainText(`$env:API_BASE = '${baseURL ?? ""}'`);
    await expect(command).toContainText("install.ps1");
  });

  // IDN-021 (task file: when /worker/releases is not 200 the command has no GIT_AI_RELEASE_TAG)
  test("without a release version the command omits GIT_AI_RELEASE_TAG", async ({ page }) => {
    await mockInstall(page, { status: 500, body: { error: "boom" } });
    await page.goto("/install");
    await page.getByRole("button", { name: "Generate install command" }).click();
    const command = page.getByTestId("install-command");
    await expect(command).toContainText(`INSTALL_NONCE=${NONCE}`);
    await expect(command).not.toContainText("GIT_AI_RELEASE_TAG");
  });

  // ORG-020 (a pending person gets 403 pending_approval: the page sends them to /pending)
  test("a pending person is sent to the waiting page", async ({ page }) => {
    await mockSession(page, sessionOf("member", { pending: true, home_org_slug: null, orgs: [], org: null }));
    await page.goto("/install");
    await expect(page).toHaveURL("/pending");
  });
});

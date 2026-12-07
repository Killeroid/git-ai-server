import { expect, test } from "@playwright/test";
import { field } from "./helpers";

// Runs only against a running stack with the web profile built with NEXT_PUBLIC_DEV_AUTH=1:
//   PLAYWRIGHT_BASE_URL=https://gitai.localtest.me pnpm test:e2e --grep @stack
test.describe("@stack device flow against the real api", () => {
  test.skip(process.env.PLAYWRIGHT_BASE_URL === undefined, "needs a running stack (PLAYWRIGHT_BASE_URL)");

  // IDN-014
  test("device page approves a real device code @stack", async ({ page, request }) => {
    const started = await request.post("/worker/oauth/device/code", { data: {} });
    expect(started.status()).toBe(200);
    const startedBody: unknown = await started.json();
    const device_code = field(startedBody, "device_code");
    const code = field(startedBody, "user_code");
    expect(typeof device_code).toBe("string");
    expect(typeof code).toBe("string");
    const user_code = typeof code === "string" ? code : "";

    await page.goto(`/login?return_to=${encodeURIComponent(`/device?user_code=${user_code}`)}`);
    await page.getByLabel("Dev email").fill("device-e2e@acme.test");
    await page.getByRole("button", { name: "Sign in as dev user" }).click();
    await expect(page).toHaveURL(`/device?user_code=${user_code}`);
    await page.getByRole("button", { name: "Approve" }).click();
    await expect(page.getByText("Approved. You can return to your terminal.")).toBeVisible();

    const token = await request.post("/worker/oauth/token", {
      data: {
        grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        device_code,
        client_id: "git-ai-cli",
      },
    });
    expect(token.status()).toBe(200);
    expect(typeof field(await token.json(), "access_token")).toBe("string");
  });
});

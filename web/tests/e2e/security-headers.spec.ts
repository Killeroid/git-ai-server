import { expect, test } from "@playwright/test";
import { mockSession, sessionOf } from "./helpers";

// Review note T13-R1: every page response carries the framing and referrer protections.
// (A script-src CSP is a later follow-up.)
for (const path of ["/device", "/settings/api-keys", "/login"]) {
  test(`security headers on ${path}`, async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    const res = await page.goto(path);
    const h = res?.headers() ?? {};
    expect(h["content-security-policy"]).toBe(
      "frame-ancestors 'none'; base-uri 'self'; form-action 'self'; object-src 'none'",
    );
    expect(h["x-frame-options"]).toBe("DENY");
    expect(h["referrer-policy"]).toBe("same-origin");
    expect(h["x-content-type-options"]).toBe("nosniff");
  });
}

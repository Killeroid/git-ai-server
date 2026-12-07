import { expect, test } from "@playwright/test";
import { json, mockSession, sessionOf } from "./helpers";

const SIGN_IN_REQUIRED = { error: { code: "unauthenticated", message: "sign in" } };

test.describe("login", () => {
  // IDN-036, DSH-025
  test("unauthenticated visit to an org page is sent to login with return_to", async ({ page }) => {
    await mockSession(page, null);
    await page.goto("/o/acme/repos");
    await expect(page).toHaveURL("/login?return_to=%2Fo%2Facme%2Frepos");
    await expect(page.getByRole("heading", { name: "Sign in" })).toBeVisible();
  });

  // IDN-036, DSH-025
  test("the dev form posts /auth/dev-login and lands on return_to", async ({ page }) => {
    let signedIn = false;
    let posted: unknown = null;
    await page.route("**/v1/session", (route) =>
      signedIn ? json(route, 200, sessionOf("member")) : json(route, 401, SIGN_IN_REQUIRED),
    );
    await page.route("**/auth/dev-login", (route) => {
      signedIn = true;
      posted = route.request().postDataJSON();
      return json(route, 200, sessionOf("member"));
    });
    await page.goto("/login?return_to=%2Fo%2Facme%2Frepos");
    await page.getByLabel("Dev email").fill("erin@acme.test");
    await page.getByLabel("Dev role").selectOption("member");
    await page.getByLabel("Dev teams").fill("alpha, beta");
    await page.getByRole("button", { name: "Sign in as dev user" }).click();
    await expect(page).toHaveURL("/o/acme/repos");
    await expect(page.getByRole("heading", { name: "Repos" })).toBeVisible();
    expect(posted).toEqual({ email: "erin@acme.test", role: "member", teams: ["alpha", "beta"] });
  });

  // IDN-042 (09 section 10 G39 item 4: provider_id from /auth/discover)
  test("email first: discovery offers the provider button and starts the OIDC flow", async ({ page }) => {
    await page.route("**/auth/discover", (route) =>
      json(route, 200, { methods: ["oidc"], provider_id: "entra-acme", provider_name: "Acme Entra" }),
    );
    await page.route("**/auth/oidc/**", (route) =>
      route.fulfill({ status: 200, contentType: "text/html", body: "ok" }),
    );
    await page.goto("/login?return_to=%2Fo%2Facme%2Frepos");
    await page.getByLabel("Work email").fill("erin@acme.test");
    await page.getByRole("button", { name: "Continue" }).click();
    await page.getByRole("button", { name: "Sign in with Acme Entra" }).click();
    await expect(page).toHaveURL(
      "/auth/oidc/entra-acme/login?login_hint=erin%40acme.test&return_to=%2Fo%2Facme%2Frepos",
    );
  });

  // IDN-043
  test("email first: an email-code method shows the code form", async ({ page }) => {
    await page.route("**/auth/discover", (route) => json(route, 200, { methods: ["email_code"] }));
    await page.goto("/login");
    await page.getByLabel("Work email").fill("new.person@acme.test");
    await page.getByRole("button", { name: "Continue" }).click();
    await expect(page.getByTestId("email-code-form")).toBeVisible();
    await expect(page.getByRole("button", { name: /Sign in with/ })).toHaveCount(0);
  });

  // IDN-007, IDN-002
  test("callback failure codes are shown in plain words", async ({ page }) => {
    // (Next.js has its own empty role=alert element for route announcements: look for the one with the text)
    const alert = (text: string) => page.getByRole("alert").filter({ hasText: text });
    await page.goto("/login?error=state_invalid");
    await expect(alert("Your sign-in link expired. Try again.")).toBeVisible();
    await page.goto("/login?error=account_disabled");
    await expect(alert("Your account is disabled. Contact an administrator.")).toBeVisible();
    await page.goto("/login?error=token_exchange_failed");
    await expect(alert("Sign-in failed. Try again.")).toBeVisible();
  });
});

import { expect, test, type Page } from "@playwright/test";
import type { ApiKeyListItem } from "../../src/lib/types";
import { field, json, mockSession, sessionOf } from "./helpers";

// Built at run time so that no secret-shaped literal sits in the source (AGENTS.md section 3, gitleaks).
const FULL_KEY = ["gai", "AbCd1234", "x".repeat(32)].join("_");
const KEYS_URL = /\/v1\/api-keys(\?.*)?$/;

function item(over: Partial<ApiKeyListItem> = {}): ApiKeyListItem {
  return {
    id: "0190d3f2-0000-7000-8000-0000000000c1",
    name: "laptop",
    key_prefix: "AbCd1234",
    principal_type: "personal",
    scopes: ["analyze:read"],
    created_at: "2026-12-01T10:00:00Z",
    expires_at: "2027-03-01T10:00:00Z",
    last_used_at: null,
    revoked_at: null,
    created_by_active: true,
    ...over,
  };
}

/** A tiny in-memory api for /v1/api-keys; returns what the page sent. */
async function mockKeys(page: Page, initial: ApiKeyListItem[]) {
  const keys = [...initial];
  const seen: { posted: unknown[]; deleted: string[]; csrf: (string | undefined)[]; allQueries: string[] } = {
    posted: [],
    deleted: [],
    csrf: [],
    allQueries: [],
  };
  await page.route(KEYS_URL, async (route) => {
    const req = route.request();
    seen.csrf.push(req.headers()["x-requested-with"]);
    if (req.method() === "POST") {
      const body: unknown = req.postDataJSON();
      seen.posted.push(body);
      await new Promise((resolve) => setTimeout(resolve, 300)); // a slow api: the second click arrives meanwhile
      const name = field(body, "name");
      const created = item({
        id: `0190d3f2-0000-7000-8000-0000000000d${String(keys.length)}`,
        name: typeof name === "string" ? name : "unnamed",
      });
      keys.unshift(created);
      return json(route, 201, { ...created, key: FULL_KEY });
    }
    seen.allQueries.push(new URL(req.url()).search);
    return json(route, 200, keys);
  });
  await page.route("**/v1/api-keys/*", (route) => {
    const id = new URL(route.request().url()).pathname.split("/").pop() ?? "";
    seen.deleted.push(id);
    seen.csrf.push(route.request().headers()["x-requested-with"]);
    const k = keys.find((x) => x.id === id);
    if (k !== undefined) {
      k.revoked_at = "2026-12-03T09:00:00Z";
    }
    return json(route, 204, null);
  });
  return seen;
}

test.describe("api keys", () => {
  // IDN-023
  test("a created personal key is shown once and only its prefix after reload", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    const seen = await mockKeys(page, []);
    await page.goto("/settings/api-keys");
    await page.getByLabel("Key name").first().fill("laptop");
    await page.getByRole("button", { name: "Create personal key" }).click();
    const dialog = page.getByRole("dialog");
    await expect(dialog).toContainText(FULL_KEY);
    await expect(dialog).toContainText("This key is shown once.");
    await dialog.getByRole("button", { name: "Close" }).click();
    await expect(page.getByText(FULL_KEY)).toHaveCount(0);
    await page.reload();
    await expect(page.getByText("gai_AbCd1234…")).toBeVisible();
    await expect(page.getByText(FULL_KEY)).toHaveCount(0);
    expect(seen.posted).toEqual([{ name: "laptop", principal_type: "personal", expires_in_days: 90 }]);
    expect(seen.csrf).toContain("gitai-web");
  });

  // IDN-023 (review note T13-R7: a double click creates exactly one key, for both forms)
  test("a double click on a create button creates exactly one key", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    const seen = await mockKeys(page, []);
    await page.goto("/settings/api-keys");
    await page.getByLabel("Key name").first().fill("laptop");
    await page.getByRole("button", { name: "Create personal key" }).dblclick();
    await expect(page.getByRole("dialog")).toBeVisible();
    await page.getByRole("dialog").getByRole("button", { name: "Close" }).click();
    await page.getByLabel("Key name").nth(1).fill("ci-uploader");
    await page.getByLabel("notes:read").check();
    await page.getByRole("button", { name: "Create org key" }).dblclick();
    await expect(page.getByRole("dialog")).toBeVisible();
    expect(seen.posted).toHaveLength(2);
  });

  // IDN-025, IDN-026
  test("revoke asks for a confirmation in the page and then sends DELETE", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    const seen = await mockKeys(page, [item()]);
    await page.goto("/settings/api-keys");
    await page.getByRole("button", { name: "Revoke key" }).click();
    await expect(page.getByText("Revoke this key? Anything that uses it stops working.")).toBeVisible();
    expect(seen.deleted).toEqual([]);
    await page.getByRole("button", { name: "Yes, revoke key" }).click();
    await expect(page.getByText("Key revoked")).toBeVisible();
    expect(seen.deleted).toEqual(["0190d3f2-0000-7000-8000-0000000000c1"]);
    await expect(page.getByRole("cell", { name: "Revoked" })).toBeVisible();
  });

  // IDN-025 (cancel leaves the key alone)
  test("cancelling the confirmation sends nothing", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    const seen = await mockKeys(page, [item()]);
    await page.goto("/settings/api-keys");
    await page.getByRole("button", { name: "Revoke key" }).click();
    await page.getByRole("button", { name: "Cancel" }).click();
    await expect(page.getByRole("button", { name: "Revoke key" })).toBeVisible();
    expect(seen.deleted).toEqual([]);
  });

  // IDN-039 (AC 3: an org key whose creator left is marked)
  test("an org key whose creator left shows the creator left badge", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    const seen = await mockKeys(page, [
      item({
        id: "0190d3f2-0000-7000-8000-0000000000e1",
        name: "deploy",
        principal_type: "service",
        scopes: ["deployments:write"],
        created_by_active: false,
      }),
      item({
        id: "0190d3f2-0000-7000-8000-0000000000e2",
        name: "other",
        principal_type: "ci",
        scopes: ["notes:read"],
      }),
    ]);
    await page.goto("/settings/api-keys");
    await page.getByLabel("All keys").check();
    await expect(page.getByText("creator left")).toHaveCount(1);
    await expect(page.getByRole("row", { name: /deploy/ })).toContainText("creator left");
    await expect.poll(() => seen.allQueries).toContain("?all=true");
  });

  // IDN-025, DSH-025 (admins get the org key form, with admin:settings among the scopes; members do not)
  test("only admins see the org key form", async ({ page }) => {
    await mockSession(page, sessionOf("member"));
    await mockKeys(page, []);
    await page.goto("/settings/api-keys");
    await expect(page.getByRole("heading", { name: "Create personal key" })).toBeVisible();
    await expect(page.getByRole("heading", { name: "Create org key" })).toHaveCount(0);
  });

  // IDN-025 (G37: the admin:settings scope is offered to org admins)
  test("an admin creates an org key with scopes", async ({ page }) => {
    await mockSession(page, sessionOf("admin"));
    const seen = await mockKeys(page, []);
    await page.goto("/settings/api-keys");
    await expect(page.getByRole("heading", { name: "Create org key" })).toBeVisible();
    await page.getByLabel("Key name").nth(1).fill("ci-uploader");
    await page.getByLabel("Type").selectOption("ci");
    await page.getByLabel("admin:settings").check();
    await page.getByLabel("notes:read").check();
    await page.getByRole("button", { name: "Create org key" }).click();
    await expect(page.getByRole("dialog")).toContainText("This key is shown once.");
    expect(seen.posted).toEqual([
      { name: "ci-uploader", principal_type: "ci", scopes: ["notes:read", "admin:settings"] },
    ]);
  });
});

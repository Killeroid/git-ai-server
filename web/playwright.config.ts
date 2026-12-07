import { defineConfig, devices } from "@playwright/test";

// With PLAYWRIGHT_BASE_URL set the specs run against a running stack (the e2e host trusts the mkcert CA, so
// `ignoreHTTPSErrors` stays false). Without it, `pnpm dev` serves the app and the specs mock the api with `page.route`.
const baseURL = process.env.PLAYWRIGHT_BASE_URL;

export default defineConfig({
  testDir: "tests",
  testMatch: "**/*.spec.ts",
  // the specs run against the production build (`pnpm build && pnpm start`); generous limits for a slow machine
  timeout: 60_000,
  expect: { timeout: 30_000 },
  fullyParallel: true,
  reporter: [["list"]],
  use: { baseURL: baseURL ?? "http://localhost:3000", ignoreHTTPSErrors: false },
  projects: [{ name: "chromium", use: { ...devices["Desktop Chrome"] } }],
  ...(baseURL === undefined
    ? {
        webServer: {
          command: "pnpm build && pnpm start",
          url: "http://localhost:3000/login",
          reuseExistingServer: process.env.CI === undefined,
          timeout: 240_000,
          env: { NEXT_PUBLIC_DEV_AUTH: "1" },
        },
      }
    : {}),
});

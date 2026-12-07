import { expect, test } from "@playwright/test";
import { sessionOf } from "../e2e/helpers";
import { ME, mockDashboard, type CubeRow } from "./helpers";
import type { CubeQuery } from "../../src/lib/metrics";

const sessionsFor =
  (seen: { own: string[] }) =>
  (q: CubeQuery): CubeRow[] | undefined => {
    if ((q.dimensions ?? []).includes("public_v1_sessions.session_id")) {
      seen.own.push(JSON.stringify(q.filters));
      return [
        {
          "public_v1_sessions.session_id": "K1",
          "public_v1_sessions.agent": "claude",
          "public_v1_sessions.repo_url": "github.com/acme/alpha",
          "public_v1_sessions.session_start_time": "2026-12-01T08:00:00.000",
        },
      ];
    }
    return undefined;
  };

test.describe("my data", () => {
  // DSH-022: the own summary and sessions render in both flag states
  for (const flag of [false, true]) {
    test(`renders the own tiles with per_person_views ${flag ? "on" : "off"}`, async ({ page }) => {
      const seen = { own: [] as string[] };
      await mockDashboard(page, {
        session: sessionOf("member", {}, { per_person_views: flag, can_view_people: false }),
        me: ME(),
        cubeRows: sessionsFor(seen),
      });
      await page.goto("/o/acme/me");
      await expect(page.getByTestId("tile-M02")).toContainText("120");
      await expect(page.getByTestId("tile-M01")).toContainText("40%");
      await expect(page.getByTestId("tile-M01")).toContainText("Coverage 90%");
      // a session count is not M40 (an active-users share): the tile carries no metric id
      const sessions = page.getByTestId("tile-sessions");
      await expect(sessions).toContainText("Sessions (30 days)");
      await expect(sessions).toContainText("7");
      await expect(page.getByTestId("tile-M40")).toHaveCount(0);
      await expect(page.getByTestId("tile-M30")).toContainText("API-equivalent cost");
      await expect(page.getByTestId("tile-M30")).toContainText("3.25");
      await expect(page.getByRole("link", { name: "Open" })).toHaveAttribute("href", "/o/acme/sessions/K1");
      await expect(page.getByRole("link", { name: "Connect GitHub" })).toBeVisible();
      // the sessions are asked for with the caller's own id
      expect(seen.own.join()).toContain("0190d3f2-0000-7000-8000-000000000001");
    });
  }

  // DSH-013: nothing in the period reads as no data, not as zeros
  test("an empty period reads No data for this period", async ({ page }) => {
    await mockDashboard(page, {
      session: sessionOf("member"),
      me: ME({
        summary: {
          landed_ai_lines_30d: 0,
          ai_share_landed_30d: null,
          coverage_30d: null,
          sessions_30d: 0,
          api_equivalent_cost_30d: 0,
        },
      }),
      cubeRows: () => [],
    });
    await page.goto("/o/acme/me");
    await expect(page.getByTestId("tile-M02")).toContainText("No data for this period");
    await expect(page.getByText("No sessions yet")).toBeVisible();
  });
});

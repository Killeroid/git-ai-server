import { expect, test } from "@playwright/test";
import { sessionOf } from "../e2e/helpers";
import { expectedMeasures, hasFilter, mockDashboard } from "./helpers";

const pct = (v: number): string => `${String(Number((v * 100).toFixed(1)))}%`;

test.describe("org overview", () => {
  // DSH-013, MET-014, DSH-012: the values are those of deploy/cube/test/expected.json (the T35 seed)
  test("shows the seeded Q1 values with coverage and the funnel", async ({ page }) => {
    const m = expectedMeasures();
    const seen = await mockDashboard(page, { session: sessionOf("member"), measures: m });
    await page.goto("/o/acme");

    const q1 = page.getByTestId("tile-M01");
    await expect(q1).toContainText(pct(m["Commits.ai_share_landed"] ?? 0));
    await expect(q1).toContainText("52.6%");
    await expect(q1).toContainText("Coverage 75%");
    await expect(q1).toContainText("Low coverage");
    await expect(q1).toContainText("M01");
    await expect(page.getByTestId("pending-count")).toContainText("1 commits waiting for a note");

    await expect(page.getByTestId("tile-M02")).toContainText(String(m["Commits.landed_ai_lines"]));
    await expect(page.getByTestId("tile-M05")).toContainText(pct(m["Commits.agent_commit_share"] ?? 0));
    await expect(page.getByTestId("funnel-stage-0")).toContainText(pct(m["Funnel.edit_acceptance"] ?? 0));
    await expect(page.getByTestId("funnel-stage-2")).toContainText(pct(m["Funnel.committed_unedited"] ?? 0));
    await expect(page.getByTestId("funnel-stage-3")).toContainText("30%");
    await expect(page.getByTestId("tile-M30")).toContainText("1.70");

    // every request is a whole-day range and names no person (the page is the org scope)
    const commits = seen.queries.filter((q) => (q.measures ?? []).includes("Commits.ai_share_landed"));
    expect(commits.length).toBeGreaterThan(0);
    for (const q of commits) {
      for (const t of q.timeDimensions ?? []) {
        expect(t.dateRange?.every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))).toBe(true);
      }
      expect(JSON.stringify(q)).not.toContain("author_person_id");
    }
    // Line survival is a Phase 2 card
    await expect(page.getByText("Line survival (M15) arrives in Phase 2.")).toBeVisible();
  });

  // MET-015: a coverage at or above the org's threshold carries no Low coverage pill
  test("reads the low-coverage threshold from /v1/me", async ({ page }) => {
    await mockDashboard(page, {
      session: sessionOf("member"),
      threshold: 0.7,
      measures: expectedMeasures(),
    });
    await page.goto("/o/acme");
    await expect(page.getByTestId("tile-M01")).toContainText("Coverage 75%");
    await expect(page.getByTestId("tile-M01").getByTestId("low-coverage")).toHaveCount(0);
  });

  // T35F1 F2: the Funnel is asked with whole days, grain year, one calendar year
  test("asks the guarded Funnel member with a year grain", async ({ page }) => {
    const seen = await mockDashboard(page, { session: sessionOf("member"), measures: expectedMeasures() });
    await page.goto("/o/acme");
    await expect(page.getByTestId("funnel-stage-3")).toContainText("30%");
    const funnel = seen.queries.find((q) => (q.measures ?? []).includes("Funnel.edit_acceptance"));
    expect(funnel?.timeDimensions?.[0]?.granularity).toBe("year");
    expect(funnel?.timeDimensions?.[0]?.dimension).toBe("Funnel.week");
    expect(hasFilter(funnel ?? {}, "Funnel.effective_team_id", "equals", [])).toBe(false);
  });
});

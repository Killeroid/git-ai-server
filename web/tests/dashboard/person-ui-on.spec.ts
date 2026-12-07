import { expect, test } from "@playwright/test";
import { sessionOf } from "../e2e/helpers";
import { TEAM_X, mockDashboard, type CubeRow } from "./helpers";
import type { CubeQuery } from "../../src/lib/metrics";

const answer = (q: CubeQuery): CubeRow[] | undefined => {
  const dims = q.dimensions ?? [];
  if (dims.includes("Commits.author_person_id")) {
    return [{ "Commits.author_person_id": "P1", "Commits.landed_ai_lines": "10" }];
  }
  if ((q.measures ?? []).includes("Commits.ai_share_landed")) {
    const forPerson = (q.filters ?? []).some((f) => f.member === "Commits.author_person_id");
    return [
      {
        "Commits.ai_share_landed": forPerson ? "0.9" : "0.4",
        "Commits.coverage_commits": "0.95",
        "Commits.pending_commits": "0",
        "Commits.landed_ai_lines": "10",
        "Commits.agent_commit_share": "0.1",
      },
    ];
  }
  return undefined;
};

test.describe("per-person UI on (PRV-008)", () => {
  // PRV-008: a manager with per_person_views on may pick a person, and the Q1 tile follows
  test("selecting P1 changes the Q1 tile", async ({ page }) => {
    const seen = await mockDashboard(page, {
      session: sessionOf("manager", {}, { can_view_people: true, per_person_views: true }),
      cubeRows: answer,
    });
    await page.goto(`/o/acme/teams/${TEAM_X}`);
    await expect(page.getByTestId("tile-M01")).toContainText("40%");
    const filter = page.getByTestId("person-filter");
    await expect(filter).toBeVisible();
    await filter.getByRole("combobox").selectOption("P1");
    await expect(page.getByTestId("tile-M01")).toContainText("90%");
    expect(
      seen.queries.some((q) =>
        (q.filters ?? []).some((f) => f.member === "Commits.author_person_id" && f.values.join() === "P1"),
      ),
    ).toBe(true);
    // the funnel has no person member: it says so instead of showing the team's figure under a person's name
    await expect(page.getByText("The funnel is not available for a single person.")).toBeVisible();
  });
});

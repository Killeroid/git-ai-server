import { expect, test } from "@playwright/test";
import { sessionOf } from "../e2e/helpers";
import { TEAM_X, expectedMeasures, mockDashboard, type CubeRow } from "./helpers";
import type { CubeQuery } from "../../src/lib/metrics";

const toolRows: CubeRow[] = [
  { "Cost.tool": "claude_code", "Cost.model": "opus", "Cost.api_equivalent_cost": "1.2" },
  { "Cost.tool": "claude_code", "Cost.model": "sonnet", "Cost.api_equivalent_cost": "0.3" },
  { "Cost.tool": "cursor", "Cost.model": "gpt", "Cost.api_equivalent_cost": "0.2" },
];

function cubeRows(seatConfigured: boolean, foundry: boolean) {
  return (q: CubeQuery): CubeRow[] | undefined => {
    const measures = q.measures ?? [];
    if (measures.includes("Cost.api_equivalent_cost") && (q.dimensions ?? []).includes("Cost.tool")) {
      return toolRows;
    }
    if (measures.includes("SeatCost.cost")) {
      return seatConfigured ? [{ "SeatCost.currency": "USD", "SeatCost.cost": "100" }] : [];
    }
    if (measures.includes("Spend.foundry_cost")) {
      return foundry ? [{ "Spend.currency": "USD", "Spend.foundry_cost": "40" }] : [];
    }
    if (measures.includes("Spend.cost_per_landed_ai_line")) {
      return [{ "Spend.currency": "USD", "Spend.cost_per_landed_ai_line": "0.5" }];
    }
    return undefined;
  };
}

test.describe("cost section", () => {
  // DSH-017, MET-036, CST-004: M30 by tool and model, kept apart from seat cost and Foundry spend
  test("shows API-equivalent cost by tool and model beside separate seat and Foundry tiles", async ({
    page,
  }) => {
    await mockDashboard(page, {
      session: sessionOf("member"),
      measures: expectedMeasures(),
      cubeRows: cubeRows(true, true),
    });
    await page.goto("/o/acme");
    const table = page.getByRole("table", { name: "API-equivalent cost by tool and model" });
    await expect(table.getByRole("row")).toHaveCount(4); // header and 3 rows
    await expect(table).toContainText("claude_code");
    await expect(table).toContainText("opus");
    await expect(table).toContainText("cursor");
    await expect(page.getByTestId("tile-M30")).toContainText("API-equivalent cost");
    await expect(page.getByTestId("tile-M31")).toContainText("Seat cost (USD)");
    await expect(page.getByTestId("tile-M31")).toContainText("100");
    await expect(page.getByTestId("tile-M32")).toContainText("Foundry spend (USD)");
    // M33 is a team-level metric: no org-level figure
    await expect(page.getByTestId("tile-M33")).toContainText("Shown per team");
    // nothing adds M30 to M31 or M32: the M30 tile is the Cube total
    await expect(page.getByTestId("tile-M30")).toContainText("1.70");
  });

  // CST-005: no seat prices means a message, never 0
  test("reads Seat prices not configured when SeatCost has no rows", async ({ page }) => {
    await mockDashboard(page, {
      session: sessionOf("member"),
      measures: expectedMeasures(),
      cubeRows: cubeRows(false, false),
    });
    await page.goto("/o/acme");
    await expect(page.getByTestId("tile-M31")).toContainText("Seat prices not configured");
    await expect(page.getByTestId("tile-M33")).toContainText("Seat prices not configured");
    await expect(page.getByTestId("tile-M32")).toContainText("Foundry spend not connected");
    await expect(page.getByTestId("tile-M31")).not.toContainText("$0");
  });

  // DSH-017, M33: a team page shows the cost per landed AI line
  test("a team page shows M33 and the budget bar by model", async ({ page }) => {
    await mockDashboard(page, {
      session: sessionOf("member"),
      measures: expectedMeasures(),
      cubeRows: cubeRows(true, false),
      budgets: {
        month: "2026-12",
        rows: [
          {
            scope_kind: "team",
            scope_id: TEAM_X,
            name: "Platform",
            budget_usd: 100,
            spent_usd: 50,
            ratio: 0.5,
            by_model: [
              { model: "opus", spent_usd: 30 },
              { model: "sonnet", spent_usd: 20 },
            ],
          },
        ],
      },
    });
    await page.goto(`/o/acme/teams/${TEAM_X}`);
    await expect(page.getByTestId("tile-M33")).toContainText("0.50");
    const budget = page.getByTestId("budget-row");
    await expect(budget).toContainText("50%");
    await expect(budget).toContainText("opus");
    await expect(budget).toContainText("M44");
    // M36 says which period it covers: the guarded CommitCost.merged_at is clipped to one calendar year
    await expect(page.getByTestId("tile-M36")).toContainText("Covers");
  });

  // PRV-008, PRV-009: a team page shows the team's budget only, never the person budgets of the whole org
  test("a team page drops person budget rows even for someone who sees people", async ({ page }) => {
    const row = (kind: "team" | "person", id: string, name: string) => ({
      scope_kind: kind,
      scope_id: id,
      name,
      budget_usd: 100,
      spent_usd: 10,
      ratio: 0.1,
      by_model: [{ model: "opus", spent_usd: 10 }],
    });
    await mockDashboard(page, {
      session: sessionOf("admin"),
      measures: expectedMeasures(),
      cubeRows: cubeRows(true, false),
      budgets: {
        month: "2026-12",
        rows: [row("team", TEAM_X, "Platform"), row("person", "P9", "Someone Else")],
      },
    });
    await page.goto(`/o/acme/teams/${TEAM_X}`);
    await expect(page.getByTestId("budget-row")).toHaveCount(1);
    await expect(page.getByText("Someone Else")).toHaveCount(0);
  });
});

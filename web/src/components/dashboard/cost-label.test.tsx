import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CostLabel } from "./CostLabel";

describe("CostLabel", () => {
  // MET-036, CST-004
  it("always words M30 as API-equivalent cost", () => {
    const html = renderToStaticMarkup(<CostLabel metricId="M30" />);
    expect(html).toContain("API-equivalent cost");
    expect(html).not.toMatch(/spend/i);
  });

  // CST-004: the per-commit and per-PR cost metrics are API-equivalent too
  it("words M34 to M36 as API-equivalent cost", () => {
    for (const id of ["M34", "M35", "M36"] as const) {
      expect(renderToStaticMarkup(<CostLabel metricId={id} />)).toContain("API-equivalent cost");
    }
  });

  // CST-004
  it("keeps seat cost and Foundry spend apart", () => {
    expect(renderToStaticMarkup(<CostLabel metricId="M31" />)).toContain("Seat cost");
    expect(renderToStaticMarkup(<CostLabel metricId="M32" />)).toContain("Foundry spend");
  });
});

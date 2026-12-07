/** M30, M34 to M36 and M38 are API-equivalent cost, never "spend" or "cost" alone; M31 and M32 are kept apart (MET-036, CST-004). */
export type CostMetric = "M30" | "M31" | "M32" | "M33" | "M34" | "M35" | "M36" | "M38";

const WORDS: Record<CostMetric, string> = {
  M30: "API-equivalent cost",
  M31: "Seat cost",
  M32: "Foundry spend",
  M33: "Cost per landed AI line",
  M34: "API-equivalent cost",
  M35: "API-equivalent cost",
  M36: "API-equivalent cost",
  M38: "API-equivalent cost",
};

export function CostLabel({ metricId }: { metricId: CostMetric }) {
  return <span>{WORDS[metricId]}</span>;
}

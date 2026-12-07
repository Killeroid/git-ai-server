import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { MetricTile } from "./MetricTile";

describe("MetricTile", () => {
  // MET-001
  it("shows the value with one decimal and the metric id", () => {
    const html = renderToStaticMarkup(
      <MetricTile label="% AI (landed)" value={0.4263} format="percent" metricId="M01" />,
    );
    expect(html).toContain("42.6%");
    expect(html).toContain("M01");
  });

  // MET-001: the metric id carries the 07 definition as its tooltip
  it("carries the 07 definition as a tooltip", () => {
    const html = renderToStaticMarkup(
      <MetricTile label="% AI" value={0.5} format="percent" metricId="M01" />,
    );
    expect(html).toContain("AI lines");
  });

  // DSH-013
  it("reads No data for this period for null, never zero", () => {
    const html = renderToStaticMarkup(
      <MetricTile label="% AI" value={null} format="percent" metricId="M01" />,
    );
    expect(html).toContain("No data for this period");
    expect(html).not.toContain("0%");
  });

  it("drops a trailing zero and formats the other kinds", () => {
    expect(
      renderToStaticMarkup(<MetricTile label="a" value={0.3} format="percent" metricId="M14" />),
    ).toContain(">30%<");
    expect(
      renderToStaticMarkup(<MetricTile label="a" value={1234} format="number" metricId="M02" />),
    ).toMatch(/1\D?234/);
    expect(
      renderToStaticMarkup(<MetricTile label="a" value={4.5} format="hours" metricId="M27" />),
    ).toContain("4.5 h");
    expect(
      renderToStaticMarkup(
        <MetricTile label="a" value={1.7} format="currency" currency="USD" metricId="M30" />,
      ),
    ).toContain("1.70");
  });
});

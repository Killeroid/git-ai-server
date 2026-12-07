import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { CoverageBadge } from "./CoverageBadge";

describe("CoverageBadge", () => {
  // MET-015
  it("shows Low coverage below the threshold only", () => {
    expect(renderToStaticMarkup(<CoverageBadge coverage={0.79} threshold={0.8} />)).toContain("Low coverage");
    expect(renderToStaticMarkup(<CoverageBadge coverage={0.8} threshold={0.8} />)).not.toContain(
      "Low coverage",
    );
    expect(renderToStaticMarkup(<CoverageBadge coverage={0.85} threshold={0.9} />)).toContain("Low coverage");
  });

  // MET-014
  it("names the coverage as a rounded percentage", () => {
    expect(renderToStaticMarkup(<CoverageBadge coverage={0.93} threshold={0.8} />)).toContain("Coverage 93%");
    expect(renderToStaticMarkup(<CoverageBadge coverage={0.75} threshold={0.8} />)).toContain("Coverage 75%");
  });

  // MET-014
  it("says Coverage unknown for null", () => {
    const html = renderToStaticMarkup(<CoverageBadge coverage={null} threshold={0.8} />);
    expect(html).toContain("Coverage unknown");
    expect(html).not.toContain("Low coverage");
  });
});

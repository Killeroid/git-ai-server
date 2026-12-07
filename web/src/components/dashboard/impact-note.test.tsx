import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { ImpactNote } from "./ImpactNote";

describe("ImpactNote", () => {
  // MET-045
  it("states associations, not causes", () => {
    const html = renderToStaticMarkup(<ImpactNote />);
    expect(html).toContain("These figures show associations, not causes.");
    expect(html).toContain("comparisons are matched where noted.");
  });
});

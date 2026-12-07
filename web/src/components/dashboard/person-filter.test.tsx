import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { PersonFilterView } from "./PersonFilter";

describe("PersonFilter", () => {
  // PRV-008: a member, or a manager with the flag off, has can_view_people false
  it("renders nothing without can_view_people", () => {
    expect(
      renderToStaticMarkup(
        <PersonFilterView allowed={false} people={[]} value="" onChange={() => undefined} />,
      ),
    ).toBe("");
  });

  // PRV-008: an admin with the flag off
  it("renders the selector with can_view_people", () => {
    const html = renderToStaticMarkup(
      <PersonFilterView allowed people={[{ id: "p1", label: "Erin" }]} value="" onChange={() => undefined} />,
    );
    expect(html).toContain('data-testid="person-filter"');
    expect(html).toContain("Erin");
  });
});

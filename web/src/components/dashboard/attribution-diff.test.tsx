import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { AttributionDiff } from "./AttributionDiff";

describe("AttributionDiff", () => {
  const render = (agent: string | null, model: string | null) =>
    renderToStaticMarkup(
      <AttributionDiff
        files={[{ path: "a.py", lines: [{ line: 1, kind: "ai", session_key: null, agent, model }] }]}
        truncated={false}
        transcriptKeys={new Set()}
        slug="acme"
      />,
    );

  // PRV-005, PRV-013 (PRV1): hidden per-line values read "not shown", never blank or an invented value
  it("says not shown for an AI line whose agent and model are hidden", () => {
    const html = render(null, null);
    expect(html).toContain("Agent and model: not shown");
    expect(html).toContain('title="not shown, not shown"');
  });

  it("shows the agent and model when the api returns them", () => {
    const html = render("claude_code", "m1");
    expect(html).toContain('title="claude_code, m1"');
    expect(html).not.toContain("not shown");
  });

  // PRV-005 (PRV1): a hidden line carries no agent or model text, even next to a line that shows them
  it("renders no agent or model text for a hidden line", () => {
    const html = renderToStaticMarkup(
      <AttributionDiff
        files={[
          {
            path: "a.py",
            lines: [
              { line: 1, kind: "ai", session_key: "k1", agent: "claude_code", model: "m1" },
              { line: 2, kind: "ai", session_key: null, agent: null, model: null },
            ],
          },
        ]}
        truncated={false}
        transcriptKeys={new Set()}
        slug="acme"
      />,
    );
    const rows = html.split("<li").slice(1);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain("claude_code");
    expect(rows[1]).not.toMatch(/claude_code|m1/);
    expect(rows[1]).toContain("not shown");
  });
});

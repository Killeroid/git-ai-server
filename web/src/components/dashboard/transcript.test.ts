import { describe, expect, it } from "vitest";
import { describeEvent } from "./transcript";

describe("describeEvent (DSH-021)", () => {
  it("reads a user text, an assistant text and a tool call", () => {
    expect(describeEvent({ type: "user", message: { role: "user", content: "hello" } })).toEqual([
      { kind: "user", text: "hello" },
    ]);
    expect(
      describeEvent({
        type: "assistant",
        message: {
          content: [
            { type: "text", text: "ok" },
            { type: "tool_use", name: "Edit", input: { file_path: "/a/b.ts" } },
          ],
        },
      }),
    ).toEqual([
      { kind: "assistant", text: "ok" },
      { kind: "tool_call", tool: "Edit", target: "/a/b.ts" },
    ]);
  });

  it("collapses a tool result and tolerates unknown shapes", () => {
    expect(
      describeEvent({ type: "user", message: { content: [{ type: "tool_result", content: "done" }] } }),
    ).toEqual([{ kind: "tool_result", text: "done" }]);
    expect(describeEvent(42)).toEqual([{ kind: "other", text: "" }]);
  });
});

// Reads one transcript event (the parsed `raw_json` of a Claude Code line) into display blocks (DSH-021). The shape is the
// agent's, not ours, so every access goes through a type guard and an unknown shape becomes an "other" block.

export type Block =
  | { kind: "user" | "assistant" | "tool_result" | "other"; text: string }
  | { kind: "tool_call"; tool: string; target: string };

function field(value: unknown, key: string): unknown {
  return typeof value === "object" && value !== null ? Reflect.get(value, key) : undefined;
}

function text(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value
      .map((part: unknown) => {
        const t = field(part, "text");
        return typeof t === "string" ? t : "";
      })
      .filter((t) => t !== "")
      .join("\n");
  }
  return "";
}

const TARGET_KEYS = ["file_path", "path", "command", "pattern", "url", "description"];

function target(input: unknown): string {
  for (const key of TARGET_KEYS) {
    const v = field(input, key);
    if (typeof v === "string") {
      return v;
    }
  }
  return "";
}

/** The blocks of one event, in order. */
export function describeEvent(raw: unknown): Block[] {
  const role = field(raw, "type");
  const message = field(raw, "message");
  const content = field(message, "content");
  const who = role === "assistant" ? "assistant" : role === "user" ? "user" : null;
  if (who === null) {
    return [{ kind: "other", text: "" }];
  }
  if (typeof content === "string") {
    return [{ kind: who, text: content }];
  }
  if (!Array.isArray(content)) {
    return [{ kind: "other", text: "" }];
  }
  const blocks: Block[] = [];
  for (const part of content as unknown[]) {
    const kind = field(part, "type");
    if (kind === "text") {
      blocks.push({ kind: who, text: text([part]) });
    } else if (kind === "tool_use") {
      const name = field(part, "name");
      blocks.push({
        kind: "tool_call",
        tool: typeof name === "string" ? name : "tool",
        target: target(field(part, "input")),
      });
    } else if (kind === "tool_result") {
      blocks.push({ kind: "tool_result", text: text(field(part, "content")) });
    }
  }
  return blocks.length === 0 ? [{ kind: "other", text: "" }] : blocks;
}

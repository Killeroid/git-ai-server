import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

function sources(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...sources(path));
    } else if (entry.name.endsWith(".ts") && !entry.name.endsWith(".test.ts") && entry.name !== "clock.ts") {
      out.push(path);
    }
  }
  return out;
}

describe("time", () => {
  // PLT-009, 09 section 9 item 3
  it("no_utc_now_outside_clock", () => {
    const offenders = sources(import.meta.dirname).filter((f) =>
      /new Date\(\)|Date\.now\(\)/.test(readFileSync(f, "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});

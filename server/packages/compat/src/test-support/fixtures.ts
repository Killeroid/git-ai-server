// Test helpers (not part of the build). CMP-011: decoder tests read $FIXTURES_DIR when set (T44's drift job),
// else the committed fixtures; the repo path may contain spaces, so paths are resolved, never shelled out.
import { ok } from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../../../../../", import.meta.url));

export function fixturesDir(): string {
  return process.env.FIXTURES_DIR ?? join(REPO_ROOT, "tests/fixtures/metrics");
}

/** `items[index]`, failing the test when it is missing. */
export function at<T>(items: readonly T[], index: number): T {
  const item = items[index];
  ok(item !== undefined, `no item at index ${String(index)}`);
  return item;
}

export function noteFixture(name: string): Promise<string> {
  return readFile(join(REPO_ROOT, "tests/fixtures/notes", name), "utf8");
}

// T15: the `replay-raw` subcommand of the api binary as a child process (SPECS ING-013: the command-line replay).
// Real stores; the child is `src/main.ts` under tsx with the scratch database's environment.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { db, type Uuid } from "@gitai/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { createScratch, type Scratch } from "./support.js";

const API_DIR = resolve(import.meta.dirname, "..");
const FIXTURE = resolve(import.meta.dirname, "../../../../tests/fixtures/metrics/committed_basic.json");

let scratch: Scratch;
let org: Uuid;
let slug: string;

interface Run {
  code: number | null;
  stdout: string;
  stderr: string;
}

function replayRaw(args: string[]): Promise<Run> {
  return new Promise((resolveRun, reject) => {
    const child = spawn(process.execPath, ["--import", "tsx", "src/main.ts", "replay-raw", ...args], {
      cwd: API_DIR,
      env: { PATH: process.env.PATH ?? "", ...scratch.env },
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (d: Buffer) => {
      stdout += d.toString();
    });
    child.stderr.on("data", (d: Buffer) => {
      stderr += d.toString();
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
    }, 90_000);
    child.on("error", reject);
    child.on("close", (code) => {
      clearTimeout(timer);
      resolveRun({ code, stdout, stderr });
    });
  });
}

const lastLine = (out: string): string => out.trim().split("\n").at(-1) ?? "";

beforeAll(async () => {
  scratch = await createScratch();
  slug = `cli-${randomBytes(3).toString("hex")}`;
  org = await scratch.insertOrg(slug);
  // an archived batch of an uploader that no longer exists: replayed as a service principal without a person
  const body = await readFile(FIXTURE);
  await db.withOrg(scratch.stores, org, (tx) => scratch.stores.raw.put(tx, org, "metrics", null, body));
}, 180_000);

afterAll(async () => {
  await scratch.drop();
});

describe("replay-raw", () => {
  const range = (): string[] => {
    const now = scratch.stores.clock.now().getTime();
    return ["--from", new Date(now - 3600_000).toISOString(), "--to", new Date(now + 60_000).toISOString()];
  };

  // ING-013 (CLI), NFR-007: prints the report and exits 0; a second run prints the same
  it("prints_the_report_and_exits_0", async () => {
    const first = await replayRaw(["--kind", "metrics", ...range(), "--org", slug]);
    expect(first.code, first.stderr).toBe(0);
    const report = z
      .object({ batches: z.number(), events: z.number(), failed_batches: z.array(z.string()) })
      .parse(JSON.parse(lastLine(first.stdout)));
    expect(report).toMatchObject({ batches: 1, failed_batches: [] });
    const second = await replayRaw(["--kind", "metrics", ...range(), "--org", slug]);
    expect(lastLine(second.stdout)).toBe(lastLine(first.stdout));
    const audit = await scratch.owner.query(
      "SELECT 1 FROM audit_log WHERE org_id = $1 AND action = 'raw.replay'",
      [org],
    );
    expect(audit.rowCount).toBe(2);
  }, 120_000);

  // ING-013 (CLI): bad input is exit code 1 with a message on stderr and no report
  it("bad_input_exits_1", async () => {
    const missing = await replayRaw(["--kind", "metrics"]);
    expect(missing.code).toBe(1);
    expect(missing.stderr).toContain("--from");
    const tooWide = await replayRaw([
      "--kind",
      "metrics",
      "--from",
      "2026-01-01T00:00:00Z",
      "--to",
      "2026-02-01T00:00:00Z",
    ]);
    expect(tooWide.code).toBe(1);
    expect(tooWide.stderr).toContain("Replay at most 7 days per call");
    expect(tooWide.stdout).toBe("");
  }, 120_000);
});

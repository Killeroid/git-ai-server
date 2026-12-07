// Unit tests of the webhook signature check (GH-004): constant-time compare over the exact bytes, and every odd
// header shape is a plain mismatch, never an exception.
import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Writable } from "node:stream";
import { AppError, createLogger } from "@gitai/core";
import { z } from "zod";
import { describe, expect, it } from "vitest";
import { storageFailure, verifySignature } from "./github_hooks.js";

const SECRET = "s3cret";
const body = Buffer.from('{"zen":"Keep it logically awesome."}');
const mac = (b: Buffer, secret = SECRET): string => createHmac("sha256", secret).update(b).digest("hex");

describe("verifySignature (GH-004)", () => {
  it("accepts the HMAC-SHA256 of the exact bytes, in either hex case", () => {
    expect(verifySignature(SECRET, body, `sha256=${mac(body)}`)).toBe(true);
    expect(verifySignature(SECRET, body, `sha256=${mac(body).toUpperCase()}`)).toBe(true);
  });

  it("rejects another secret and a body that differs by one byte", () => {
    expect(verifySignature(SECRET, body, `sha256=${mac(body, "other")}`)).toBe(false);
    expect(verifySignature(SECRET, Buffer.concat([body, Buffer.from(" ")]), `sha256=${mac(body)}`)).toBe(
      false,
    );
  });

  it("returns false for a missing, truncated, over-long, non-hex or wrongly prefixed header", () => {
    const good = mac(body);
    const headers: (string | undefined)[] = [
      undefined,
      "",
      "sha256=",
      `sha256=${good.slice(0, 62)}`,
      `sha256=${good}00`,
      `sha256=${"z".repeat(64)}`,
      good,
      `sha1=${good}`,
      ` sha256=${good}`,
      `sha256=${good} `,
      `sha256=${"a".repeat(10_000)}`,
    ];
    for (const h of headers) {
      expect(verifySignature(SECRET, body, h), String(h)).toBe(false);
    }
  });
});

describe("storageFailure (T22-R1)", () => {
  it("logs only the SQLSTATE and the delivery id, never `where` or `detail`, and keeps no cause", () => {
    const lines: string[] = [];
    const log = createLogger(
      "t",
      "debug",
      new Writable({
        write(chunk: Buffer, _enc, done) {
          lines.push(chunk.toString("utf8"));
          done();
        },
      }),
    );
    const dbError = Object.assign(new Error("invalid input syntax for type json"), {
      code: "22P05",
      where: 'JSON data, line 1: {"note":"PAYLOAD-FRAGMENT',
      detail: "PAYLOAD-DETAIL",
    });
    const e = storageFailure(dbError, log, "delivery-1");
    expect(e.status).toBe(500);
    expect(e.cause).toBe("github webhook could not be stored"); // a fixed text, not the database error
    const out = lines.join("");
    expect(out).toContain("22P05");
    expect(out).toContain("delivery-1");
    expect(out).not.toContain("PAYLOAD");
    const app = AppError.invalidRequest("x");
    expect(storageFailure(app, log, "d")).toBe(app);
  });
});

describe("App manifest (GH-002, GH-003)", () => {
  const manifest = z
    .object({ default_permissions: z.record(z.string(), z.string()), default_events: z.array(z.string()) })
    .parse(
      JSON.parse(
        readFileSync(resolve(import.meta.dirname, "../../../../../deploy/github-app/manifest.json"), "utf8"),
      ),
    );

  it("has exactly the eight read-only permissions", () => {
    expect(Object.keys(manifest.default_permissions).sort()).toEqual(
      [
        "actions",
        "checks",
        "contents",
        "deployments",
        "members",
        "metadata",
        "pull_requests",
        "statuses",
      ].sort(),
    );
    expect(Object.values(manifest.default_permissions).every((v) => v === "read")).toBe(true);
  });

  it("subscribes to exactly the 14 events (installation is sent to every App and cannot be listed)", () => {
    expect([...manifest.default_events].sort()).toEqual(
      [
        "check_run",
        "check_suite",
        "deployment",
        "deployment_status",
        "installation_repositories",
        "member",
        "organization",
        "pull_request",
        "pull_request_review",
        "pull_request_review_comment",
        "pull_request_review_thread",
        "push",
        "repository",
        "workflow_run",
      ].sort(),
    );
  });
});

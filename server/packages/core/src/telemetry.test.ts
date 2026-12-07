import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createLogger, getLogger } from "./telemetry.js";

const line = z.record(z.string(), z.unknown());

function capture(): { lines: () => Record<string, unknown>[]; write: (chunk: string) => void } {
  const out: string[] = [];
  return {
    write: (chunk: string) => {
      out.push(chunk);
    },
    lines: () => out.map((l) => line.parse(JSON.parse(l))),
  };
}

describe("telemetry", () => {
  // NFR-020, 09 section 10.8 TS9
  it("log_redaction", () => {
    const sink = capture();
    const log = createLogger("test-svc", "info", sink);
    const names = ["authorization", "cookie", "x-api-key", "token", "secret", "password", "raw_json", "body"];
    const top: Record<string, string> = {};
    const nested: Record<string, string> = {};
    for (const n of names) {
      top[n] = `top-${n}`;
      nested[n] = `nested-${n}`;
    }
    log.info(top, "top");
    log.info({ req: nested }, "nested");
    const [t, n] = sink.lines();
    expect(t?.service).toBe("test-svc");
    const inner = line.parse(n?.req);
    for (const name of names) {
      expect(t?.[name], name).toBe("***");
      expect(inner[name], name).toBe("***");
    }
    expect(JSON.stringify(sink.lines())).not.toContain("top-");
    expect(JSON.stringify(sink.lines())).not.toContain("nested-");
    expect(typeof t?.time).toBe("string");
  });

  it("log_redaction_of_request_headers", () => {
    const sink = capture();
    const log = createLogger("svc", "info", sink);
    log.info(
      { req: { headers: { authorization: "Bearer a", "x-api-key": "k", cookie: "c", host: "h" } } },
      "nested",
    );
    log.info({ headers: { authorization: "Bearer b", "x-api-key": "k2", cookie: "c2" } }, "top");
    const [nested, top] = sink.lines();
    expect(line.parse(line.parse(nested?.req).headers)).toEqual({
      authorization: "***",
      "x-api-key": "***",
      cookie: "***",
      host: "h",
    });
    expect(top?.headers).toEqual({ authorization: "***", "x-api-key": "***", cookie: "***" });
  });

  it("child_logger_carries_org_id", () => {
    const sink = capture();
    const log = createLogger("svc", "info", sink).child({ org_id: "o1", request_id: "r1" });
    log.info({ bytes: 3 }, "hello");
    expect(sink.lines()[0]).toMatchObject({
      service: "svc",
      org_id: "o1",
      request_id: "r1",
      bytes: 3,
      msg: "hello",
    });
  });

  it("get_logger_returns_last_created", () => {
    const sink = capture();
    const log = createLogger("svc2", "info", sink);
    expect(getLogger()).toBe(log);
  });
});

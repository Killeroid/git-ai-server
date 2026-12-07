// T08 integration tests: body limits per route, reply headers, error logging, readiness (Postgres, Blob, drain),
// the test clock across an api restart, probe log levels and the CLI shape of a validation error. Implements
// PLT-010, PLT-011, IDN-035, CMP-003, NFR-020, NFR-021.
import { AppError, createLogger, type Stores } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { buildApp, createApp } from "../src/app.js";
import { defineRoute } from "../src/route.js";
import { setDraining } from "../src/routes/health.js";
import { onStartup as startTestSupport } from "../src/routes/test_support.js";
import { createAppState } from "../src/state.js";
import { createScratch, type Scratch } from "./support.js";

let scratch: Scratch;

beforeAll(async () => {
  scratch = await createScratch();
}, 180_000);

afterAll(async () => {
  await scratch.drop();
}, 60_000);

afterEach(() => {
  vi.restoreAllMocks();
  setDraining(false);
});

const MIB = 1024 * 1024;

/** An app on `scratch.stores` whose logger writes into `lines` (at `level`). */
async function appWithLog(lines: string[], level = "info"): Promise<FastifyInstance> {
  const log = createLogger("gitai", level, {
    write(chunk: string): void {
      lines.push(chunk);
    },
  });
  const stores: Stores = { ...scratch.stores, log };
  return createApp(createAppState(stores));
}

const parse = (l: string): Record<string, unknown> => z.record(z.string(), z.unknown()).parse(JSON.parse(l));

describe("body limits", () => {
  it("default_limit_is_1_mib_and_a_route_can_raise_it (PLT-011)", async () => {
    const app = await createApp(createAppState(scratch.stores));
    defineRoute(app, {
      method: "POST",
      url: "/v1/t/normal",
      errorShape: "api",
      handler: () => Promise.resolve({}),
    });
    defineRoute(app, {
      method: "POST",
      url: "/worker/t/big",
      errorShape: "cli",
      rawBody: true,
      bodyLimit: 4 * MIB,
      handler: (_ctx, { body }) => Promise.resolve({ bytes: body.length }),
    });
    await app.ready();
    try {
      const headers = { "content-type": "application/json" };
      const small = await app.inject({
        method: "POST",
        url: "/v1/t/normal",
        headers,
        payload: JSON.stringify({ a: "x".repeat(MIB - 100) }),
      });
      expect(small.statusCode).toBe(200);
      const big = await app.inject({
        method: "POST",
        url: "/v1/t/normal",
        headers,
        payload: Buffer.alloc(2 * MIB, 0x20),
      });
      expect(big.statusCode).toBe(413);
      expect(big.json()).toEqual({ error: { code: "invalid_request", message: "request body too large" } });

      const accepted = await app.inject({
        method: "POST",
        url: "/worker/t/big",
        headers,
        payload: Buffer.alloc(2 * MIB, 0x20),
      });
      expect(accepted.statusCode).toBe(200);
      expect(accepted.json()).toEqual({ bytes: 2 * MIB });
      const refused = await app.inject({
        method: "POST",
        url: "/worker/t/big",
        headers,
        payload: Buffer.alloc(5 * MIB, 0x20),
      });
      expect(refused.statusCode).toBe(413);
      expect(refused.json()).toEqual({ error: "request body too large", details: "invalid_request" });
    } finally {
      await app.close();
    }
  });
});

describe("replies and errors", () => {
  it("reply_headers_can_repeat (PLT-011)", async () => {
    const app = await createApp(createAppState(scratch.stores));
    defineRoute(app, {
      method: "GET",
      url: "/t/cookies",
      errorShape: "api",
      handler: () =>
        Promise.resolve({ status: 200, headers: { "set-cookie": ["a=1; Path=/", "b=2; Path=/"] }, body: {} }),
    });
    await app.ready();
    try {
      const res = await app.inject({ method: "GET", url: "/t/cookies" });
      expect(res.headers["set-cookie"]).toEqual(["a=1; Path=/", "b=2; Path=/"]);
    } finally {
      await app.close();
    }
  });

  it("server_errors_are_logged_with_the_request_id (IDN-035, NFR-020)", async () => {
    const lines: string[] = [];
    const app = await appWithLog(lines);
    const fail = (url: string, error: Error): void => {
      defineRoute(app, { method: "GET", url, errorShape: "api", handler: () => Promise.reject(error) });
    };
    fail("/t/internal", new Error("secret internals"));
    fail("/t/startup", AppError.coded(500, "internal", "startup text"));
    fail("/t/unavailable", AppError.coded(503, "unavailable", "try later"));
    fail("/t/stub", AppError.notImplemented());
    fail("/t/client", AppError.notFound("nope"));
    await app.ready();
    try {
      for (const [url, id] of [
        ["/t/internal", "r-internal"],
        ["/t/startup", "r-startup"],
        ["/t/unavailable", "r-unavailable"],
        ["/t/stub", "r-stub"],
        ["/t/client", "r-client"],
      ] as const) {
        await app.inject({ method: "GET", url, headers: { "x-request-id": id } });
      }
    } finally {
      await app.close();
    }
    const failed = lines.map(parse).filter((l) => l.msg === "request failed");
    const byId = (id: string): Record<string, unknown> | undefined => failed.find((l) => l.request_id === id);
    expect(byId("r-internal")?.level).toBe(50);
    expect(byId("r-startup")).toMatchObject({ level: 50, status: 500, code: "internal" });
    expect(byId("r-unavailable")).toMatchObject({ level: 40, status: 503 });
    expect(byId("r-stub")).toBeUndefined();
    expect(byId("r-client")).toBeUndefined();
  });

  it("cli_validation_error_shape (CMP-003)", async () => {
    const app = await createApp(createAppState(scratch.stores));
    defineRoute(app, {
      method: "POST",
      url: "/worker/t/validate",
      errorShape: "cli",
      schema: { body: z.object({ n: z.number() }) },
      handler: () => Promise.resolve({}),
    });
    await app.ready();
    try {
      const res = await app.inject({ method: "POST", url: "/worker/t/validate", payload: { n: "x" } });
      expect(res.statusCode).toBe(400);
      expect(res.json()).toMatchObject({ details: "invalid_request" });
      expect(typeof res.json<{ error: unknown }>().error).toBe("string");
    } finally {
      await app.close();
    }
  });

  it("probe_lines_are_debug (NFR-020)", async () => {
    const info: string[] = [];
    const quiet = await appWithLog(info, "info");
    const debug: string[] = [];
    const loud = await appWithLog(debug, "debug");
    for (const app of [quiet, loud]) {
      defineRoute(app, {
        method: "GET",
        url: "/healthz",
        errorShape: "api",
        handler: () => Promise.resolve({}),
      });
      await app.ready();
    }
    try {
      await quiet.inject({ method: "GET", url: "/healthz" });
      await loud.inject({ method: "GET", url: "/healthz" });
    } finally {
      await quiet.close();
      await loud.close();
    }
    expect(info.map(parse).filter((l) => l.msg === "request")).toEqual([]);
    expect(debug.map(parse).filter((l) => l.msg === "request" && l.path === "/healthz")).toHaveLength(1);
  });
});

describe("readiness", () => {
  it("readyz_not_ready_when_postgres_is_down (NFR-021)", async () => {
    vi.spyOn(scratch.stores.pg, "selectNoFrom").mockImplementation(() => {
      throw AppError.internal("postgres down");
    });
    const app = await buildApp(createAppState(scratch.stores));
    try {
      const res = await app.inject({ method: "GET", url: "/readyz" });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: "not_ready", failed: ["postgres"] });
    } finally {
      await app.close();
    }
  });

  it("readyz_not_ready_when_blob_is_down (NFR-021)", async () => {
    vi.spyOn(scratch.stores.blob, "exists").mockRejectedValue(AppError.internal("blob down"));
    const app = await buildApp(createAppState(scratch.stores));
    try {
      const res = await app.inject({ method: "GET", url: "/readyz" });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: "not_ready", failed: ["blob"] });
    } finally {
      await app.close();
    }
  });

  it("readyz_is_503_while_draining_but_healthz_stays_200 (NFR-021)", async () => {
    const app = await buildApp(createAppState(scratch.stores));
    try {
      setDraining(true);
      const res = await app.inject({ method: "GET", url: "/readyz" });
      expect(res.statusCode).toBe(503);
      expect(res.json()).toEqual({ status: "not_ready", failed: ["shutting_down"] });
      expect((await app.inject({ method: "GET", url: "/healthz" })).statusCode).toBe(200);
      setDraining(false);
      expect((await app.inject({ method: "GET", url: "/readyz" })).statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });
});

describe("test clock across a restart", () => {
  it("startup_reads_the_stored_clock (PLT-010)", async () => {
    const clock = scratch.stores.test_clock;
    expect(clock).not.toBeNull();
    await scratch.owner.query(
      "INSERT INTO deployment_settings (key, value) VALUES ('test.clock_now', to_jsonb($1::text)) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value",
      ["2030-05-06T07:08:09Z"],
    );
    clock?.set(null);
    await startTestSupport(createAppState(scratch.stores));
    expect(clock?.get()?.toISOString()).toBe("2030-05-06T07:08:09.000Z");

    // a JSON null (cleared) or a missing row leaves the system clock alone
    await scratch.owner.query(
      "UPDATE deployment_settings SET value = 'null'::jsonb WHERE key = 'test.clock_now'",
    );
    clock?.set(null);
    await startTestSupport(createAppState(scratch.stores));
    expect(clock?.get()).toBeNull();
    await scratch.owner.query("DELETE FROM deployment_settings WHERE key = 'test.clock_now'");
    await startTestSupport(createAppState(scratch.stores));
    expect(clock?.get()).toBeNull();
  });
});

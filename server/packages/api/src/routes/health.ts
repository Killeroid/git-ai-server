// Owned by T08 (09 section 4.2, 10 G10; NFR-021).
import { AppError, type Stores } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { defineRoute, type HttpReply } from "../route.js";

interface Ready {
  status: "ready" | "not_ready";
  failed?: string[];
}

const PROBE_TIMEOUT_MS = 2000;

/** Set on SIGTERM: `/readyz` answers 503 so the load balancer stops sending traffic before the app closes. */
let draining = false;

export function setDraining(value: boolean): void {
  draining = value;
}

/** Runs `probe`; a rejection or a timeout is "not reachable". The timer is always cleared. */
async function reachable(probe: (signal: AbortSignal) => Promise<unknown>): Promise<boolean> {
  const abort = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      abort.abort();
      reject(AppError.internal("probe timed out"));
    }, PROBE_TIMEOUT_MS);
  });
  try {
    await Promise.race([probe(abort.signal), timeout]);
    return true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

async function failedStores(stores: Stores): Promise<string[]> {
  const probes: [string, (signal: AbortSignal) => Promise<unknown>][] = [
    ["postgres", () => stores.pg.selectNoFrom((eb) => eb.val(1).as("ok")).execute()],
    [
      "clickhouse",
      async (signal) => {
        const result = await stores.ch.query({
          query: "SELECT 1",
          format: "JSONEachRow",
          abort_signal: signal,
        });
        return result.json();
      },
    ],
    ["blob", () => stores.blob.exists("_readyz")],
  ];
  const results = await Promise.all(probes.map(([, probe]) => reachable(probe)));
  return probes.flatMap(([name], i) => (results[i] === true ? [] : [name]));
}

export function routes(app: FastifyInstance): void {
  // the process only
  defineRoute(app, {
    method: "GET",
    url: "/healthz",
    errorShape: "api",
    handler: () => Promise.resolve({ status: "ok" }),
  });
  defineRoute(app, {
    method: "GET",
    url: "/readyz",
    errorShape: "api",
    handler: async (ctx): Promise<HttpReply<Ready>> => {
      const failed = draining ? ["shutting_down"] : await failedStores(ctx.stores);
      if (failed.length === 0) {
        return { status: 200, body: { status: "ready" } };
      }
      ctx.log.warn({ org_id: "platform", failed }, "not ready");
      return { status: 503, body: { status: "not_ready", failed } };
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}

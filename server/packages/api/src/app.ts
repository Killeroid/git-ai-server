// Owned by T08.
// The Fastify app (09 section 4, 5.9): hooks, parsers, error handling, then every route module.
import cookie from "@fastify/cookie";
import { connectStores, createLogger, newId, type Config, type Stores } from "@gitai/core";
import Fastify, { LogController, type FastifyInstance, type FastifyServerOptions } from "fastify";
import { registerErrorHandling } from "./errors.js";
import { setDraining } from "./routes/health.js";
import { onStartupAll, registerRoutes } from "./routes/index.js";
import { createAppState, type AppState } from "./state.js";

const PORT = 8080;
/** How long `serve` keeps answering (with `/readyz` at 503) after SIGTERM before it closes the app. */
const DEFAULT_DRAIN_MS = 5000;
/** Fastify's own default (09 section 5.9, TS11 item 4): unauthenticated routes must not buffer more. Ingest routes set `bodyLimit` in `defineRoute`. */
const BODY_LIMIT = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 120_000;
/** A request id from the client is echoed only when it is a plain token (it goes into logs and a header). */
const REQUEST_ID = /^[A-Za-z0-9._-]{1,128}$/;

/** `//worker/...` becomes `/worker/...` before routing (NOT-003, ING-018; the CLI does not trim OAuth URLs, 05 section 1.1). */
function collapseSlashes(url: string | undefined): string {
  const full = url ?? "/";
  const q = full.indexOf("?");
  const path = q === -1 ? full : full.slice(0, q);
  return path.includes("//") ? path.replace(/\/{2,}/g, "/") + (q === -1 ? "" : full.slice(q)) : full;
}

function pathOf(url: string): string {
  return url.split("?")[0] ?? "";
}

/** Everything but the route modules; the resolver tests build their own routes on it. */
export async function createApp(state: AppState): Promise<FastifyInstance> {
  // typed as the default options so the instance is a plain `FastifyInstance` (pino's `Logger` is a subtype of the base logger)
  const options: FastifyServerOptions = {
    loggerInstance: state.stores.log,
    // no framework request lines: the one `onResponse` line below carries the fields of NFR-020
    logController: new LogController({ disableRequestLogging: true, requestIdLogLabel: "request_id" }),
    genReqId: (req) => {
      const given = req.headers["x-request-id"];
      return typeof given === "string" && REQUEST_ID.test(given) ? given : newId();
    },
    routerOptions: { ignoreDuplicateSlashes: true },
    rewriteUrl: (req) => collapseSlashes(req.url),
    bodyLimit: BODY_LIMIT,
    requestTimeout: REQUEST_TIMEOUT_MS,
    forceCloseConnections: "idle",
  };
  const app = Fastify(options);
  app.decorate("state", state);
  app.decorateRequest("org_id", null);
  await app.register(cookie);

  app.addHook("onRequest", (req, reply, done) => {
    reply.header("x-request-id", req.id);
    done();
  });
  app.addHook("onResponse", (req, reply, done) => {
    // never headers or bodies (TS9)
    const path = pathOf(req.url);
    // probes every few seconds would drown the log
    const level = path === "/healthz" || path === "/readyz" ? "debug" : "info";
    req.log[level](
      {
        org_id: req.org_id,
        method: req.method,
        path,
        status: reply.statusCode,
        duration_ms: Math.round(reply.elapsedTime),
      },
      "request",
    );
    done();
  });

  // JSON with an empty body is `undefined` (a stub POST answers 501, not 400); every other content type, and none,
  // arrives as a Buffer (never 415). Raw-body routes replace these in their own scope (route.ts).
  const parseJson = app.getDefaultJsonParser("error", "error");
  app.removeAllContentTypeParsers();
  app.addContentTypeParser("application/json", { parseAs: "string" }, (req, body: string, done) => {
    if (body === "") {
      done(null, undefined);
    } else {
      void parseJson(req, body, done);
    }
  });
  app.addContentTypeParser("*", { parseAs: "buffer" }, (_req, body, done) => {
    done(null, body);
  });

  registerErrorHandling(app);
  return app;
}

/** All route modules registered; `inject`-able (not listening). */
export async function buildApp(state: AppState): Promise<FastifyInstance> {
  const app = await createApp(state);
  registerRoutes(app, state);
  return app;
}

/** Connects the stores, serves on port 8080 and resolves after a graceful shutdown (SIGTERM or SIGINT). */
export async function serve(config: Config, opts: { drain_ms?: number } = {}): Promise<void> {
  const connected = await connectStores(config);
  // `stores.log` carries the service name "gitai"; the api logs as "api" (docs/questions/T03-q2.md)
  const stores: Stores = { ...connected, log: createLogger("api", config.log_level) };
  const state = createAppState(stores);
  const app = await buildApp(state);
  try {
    await onStartupAll(state);
    await app.listen({ host: "0.0.0.0", port: PORT });
    stores.log.info({ org_id: "platform", port: PORT }, "api listening");
    await new Promise<void>((resolve) => {
      const stop = (): void => {
        resolve();
      };
      process.once("SIGTERM", stop);
      process.once("SIGINT", stop);
    });
    stores.log.info({ org_id: "platform" }, "api draining");
    setDraining(true);
    await new Promise((r) => setTimeout(r, opts.drain_ms ?? DEFAULT_DRAIN_MS));
    stores.log.info({ org_id: "platform" }, "api shutting down");
  } finally {
    // stops accepting, lets in-flight requests finish, closes idle keep-alive connections
    await app.close();
    await stores.close();
  }
}

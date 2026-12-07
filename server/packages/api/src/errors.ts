// Owned by T08.
// The two error shapes (09 section 4.1 and 10 C4, TS4) and the Fastify error and not-found handlers.
import { AppError } from "@gitai/core";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";

/** `"api"`: `/v1`, `/auth`, `/hooks`, `/.well-known`, `/internal`. `"cli"`: `/worker` and `/api` (the stock CLI). */
export type ErrorShape = "api" | "cli";

declare module "fastify" {
  interface FastifyContextConfig {
    errorShape?: ErrorShape;
  }
}

/** 09 section 4.1, IDN-035. */
export function apiErrorBody(e: AppError): { error: { code: string; message: string } } {
  return { error: { code: e.code, message: e.publicMessage() } };
}

/** 05 section 1.3, 09 section 10 C4, CMP-003. */
export function cliErrorBody(e: AppError): { error: string; details: string } {
  return { error: e.publicMessage(), details: e.code };
}

/** A request that matches no route, or fails before one is chosen, uses the shape its URL prefix implies. */
function shapeOf(req: FastifyRequest): ErrorShape {
  const configured = req.routeOptions.config.errorShape;
  if (configured !== undefined) {
    return configured;
  }
  const path = req.url.split("?")[0] ?? "";
  const cli = ["/worker", "/api"].some((prefix) => path === prefix || path.startsWith(`${prefix}/`));
  return cli ? "cli" : "api";
}

/** The status of a Fastify error for a client mistake (413 body too large, 400 bad JSON, ...), else null. */
function clientStatus(e: unknown): number | null {
  if (typeof e === "object" && e !== null && "statusCode" in e && typeof e.statusCode === "number") {
    return e.statusCode >= 400 && e.statusCode < 500 ? e.statusCode : null;
  }
  return null;
}

function toAppError(e: unknown): AppError {
  if (e instanceof AppError) {
    return e;
  }
  const status = clientStatus(e);
  if (status !== null) {
    // 09 section 4.1 has no code for these: `invalid_request` with a fixed text, never the framework's message
    return AppError.coded(
      status,
      "invalid_request",
      status === 413 ? "request body too large" : "invalid request",
    );
  }
  return AppError.from(e);
}

function send(req: FastifyRequest, reply: FastifyReply, e: AppError): FastifyReply {
  const body = shapeOf(req) === "cli" ? cliErrorBody(e) : apiErrorBody(e);
  return reply.status(e.status).send(body);
}

export function registerErrorHandling(app: FastifyInstance): void {
  app.setErrorHandler((error, req, reply) => {
    const e = toAppError(error);
    if (e.status >= 500 && e.status !== 501) {
      // the full error goes to the log, never to the client (TS4); a 501 is a stub, not a failure
      const fields = { err: e.cause ?? error, status: e.status, code: e.code, request_id: req.id };
      if (e.status === 503) {
        req.log.warn(fields, "request failed");
      } else {
        req.log.error(fields, "request failed");
      }
    }
    return send(req, reply, e);
  });
  app.setNotFoundHandler((req, reply) => send(req, reply, AppError.notFound("route not found")));
}

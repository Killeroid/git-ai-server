// Owned by T19 (09 section 4.2, 10 G33 item 1, G36 item 10; docs/tasks/T19-otel-user-tokens.md "OTLP ingest proxy").
// `POST /v1/otlp/v1/{metrics,logs,traces}`: validates the OTel JWT, then forwards the exact bytes to the collector with the
// identity and org from the token, so nobody can send OTel data as someone else (D51, D62). Not archived to `raw/` (D52 covers CLI uploads).
import { AppError, db, pending, type RawKind, type Stores, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { defineRoute, type HttpReply } from "../route.js";
import { verifyOtelToken } from "../otel-jwt.js";

const SIGNALS = ["metrics", "logs", "traces"] as const;
type Signal = (typeof SIGNALS)[number];
type OtlpKind = Extract<RawKind, "otlp_metrics" | "otlp_logs" | "otlp_traces">;
const KIND: Record<Signal, OtlpKind> = { metrics: "otlp_metrics", logs: "otlp_logs", traces: "otlp_traces" };

const BODY_LIMIT = 16 * 1024 * 1024;
const UPSTREAM_TIMEOUT_MS = 10_000;
const RETRY_AFTER_S = "5";
const BEARER = /^Bearer\s+(\S+)$/i;
/** A header value fetch accepts for the subject: printable ASCII only. */
const HEADER_SAFE = /^[\x21-\x7e]+$/;

/** What the collector (or the proxy itself) answered. `headers` holds only what the caller should return. */
export interface ForwardReply {
  status: number;
  body: Buffer;
  headers: Record<string, string>;
}

const counts = new Map<number, number>();

function count(status: number): void {
  counts.set(status, (counts.get(status) ?? 0) + 1);
}

function errorReply(
  status: number,
  code: string,
  message: string,
  headers: Record<string, string> = {},
): ForwardReply {
  return {
    status,
    body: Buffer.from(JSON.stringify({ error: { code, message } })),
    headers: { "content-type": "application/json", ...headers },
  };
}

/**
 * Sends one OTLP batch to the collector as `person_email` (null: the shared token, no subject) in `org`. Used by the
 * proxy and by T15's release of held batches (09 section 10 G36 item 10). It never throws for a collector problem: a
 * connection error or the 10 s timeout is a 503 reply with `Retry-After: 5`, so a caller can tell a retry from a final answer.
 * The collector's `content-encoding` and `content-length` are dropped because `fetch` has already decoded the body.
 */
async function forward(
  stores: Stores,
  person_email: string | null,
  org: Uuid,
  kind: OtlpKind,
  bytes: Uint8Array,
  content_type: string | null,
  content_encoding: string | null,
): Promise<ForwardReply> {
  const proxy_token = stores.config.otel_proxy_token;
  if (proxy_token === null) {
    throw AppError.internal("OTEL_PROXY_TOKEN is not set");
  }
  if (person_email !== null && !HEADER_SAFE.test(person_email)) {
    return errorReply(400, "invalid_request", "the account address cannot be sent as a header");
  }
  const headers: Record<string, string> = {
    authorization: `Bearer ${proxy_token.reveal()}`,
    "x-gitai-org-id": org,
  };
  if (person_email !== null) {
    headers["x-gitai-subject"] = person_email;
  }
  if (content_type !== null) {
    headers["content-type"] = content_type;
  }
  if (content_encoding !== null) {
    headers["content-encoding"] = content_encoding;
  }
  const url = `${stores.config.otel_collector_url.replace(/\/+$/, "")}/v1/${kind.slice("otlp_".length)}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers,
      body: bytes,
      signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS),
    });
    const type = res.headers.get("content-type");
    return {
      status: res.status,
      body: Buffer.from(await res.arrayBuffer()),
      headers: type === null ? {} : { "content-type": type },
    };
  } catch {
    stores.log.warn({ org_id: org, kind }, "otlp collector unreachable");
    return errorReply(503, "internal", "the collector is not reachable; retry later", {
      "retry-after": RETRY_AFTER_S,
    });
  }
}

export const otlpProxy = { forward, statusCounts: (): ReadonlyMap<number, number> => counts };

/** What a collector answers to an accepted export, for a batch held instead of forwarded (JSON or protobuf, both empty). */
function heldReply(content_type: string | null): ForwardReply {
  if (content_type === null || content_type.toLowerCase().startsWith("application/json")) {
    return {
      status: 200,
      body: Buffer.from('{"partialSuccess":{}}'),
      headers: { "content-type": "application/json" },
    };
  }
  return { status: 200, body: Buffer.alloc(0), headers: { "content-type": content_type } };
}

export function routes(app: FastifyInstance): void {
  for (const signal of SIGNALS) {
    defineRoute(app, {
      method: "POST",
      url: `/v1/otlp/v1/${signal}`,
      errorShape: "api",
      rawBody: true,
      bodyLimit: BODY_LIMIT,
      handler: async (ctx, { body }): Promise<HttpReply<Buffer>> => {
        const { stores } = ctx;
        if (stores.config.otel_authenticator !== "proxy") {
          throw AppError.notFound("route not found");
        }
        const token = BEARER.exec(ctx.req.headers.authorization ?? "")?.[1];
        if (token === undefined) {
          throw AppError.unauthenticated();
        }
        const claims = await verifyOtelToken(stores, token);
        const shared = claims.email === "shared";
        let org: Uuid;
        if (shared) {
          // the shared token names no person and no org: valid only while the deployment has exactly one (G36 item 15)
          const orgs = await stores.pg
            .selectFrom("orgs")
            .select((eb) => eb.fn.countAll<string>().as("n"))
            .executeTakeFirst();
          if (Number(orgs?.n ?? 0) > 1) {
            throw AppError.coded(
              401,
              "shared_token_single_org",
              "the shared token works only with one organisation",
            );
          }
          org = stores.config.default_org_id;
        } else if (claims.org_id === null) {
          throw AppError.unauthenticated();
        } else {
          org = claims.org_id;
        }
        const content_type = ctx.req.headers["content-type"] ?? null;
        const content_encoding = ctx.req.headers["content-encoding"] ?? null;
        let out: ForwardReply;
        if (claims.pending) {
          // a person awaiting join approval: held, never sent to the collector (ORG-021, G35 item 8)
          await db.withOrg(stores, org, (tx) =>
            pending.hold(
              tx,
              claims.sub,
              org,
              KIND[signal],
              body,
              content_type ?? "application/octet-stream",
              content_encoding,
            ),
          );
          out = heldReply(content_type);
        } else {
          out = await forward(
            stores,
            shared ? null : claims.email,
            org,
            KIND[signal],
            body,
            content_type,
            content_encoding,
          );
        }
        count(out.status);
        ctx.log.debug(
          {
            org_id: org,
            request_id: ctx.request_id,
            person_id: shared ? "shared" : claims.sub,
            signal,
            bytes: body.length,
            status: out.status,
          },
          "otlp proxy",
        );
        return { status: out.status, body: out.body, headers: out.headers };
      },
    });
  }
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}

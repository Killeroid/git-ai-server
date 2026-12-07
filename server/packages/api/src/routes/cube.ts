// Owned by T35 (09 section 4.2): the Cube proxies. `POST /api/cube/load` and `GET /api/cube/meta` are what the stock
// `git-ai analyze` calls (05 section 8): `x-api-key` only, errors as `{"error": "<message>"}`. `POST /v1/cube/load` and
// `GET /v1/cube/meta` are the web's, with a session and the 09 section 4.1 error body. `POST /internal/cube/sql-auth`
// is Cube's SQL API login (DSH-033), reached from inside the cluster only. Cube enforces the policy (cube.js); the api
// signs who is asking (cube-client.ts) and audit-logs reads of other people's data (PRV-005, D63). Keep `routes` and
// `onStartup` exported.
import { performance } from "node:perf_hooks";
import {
  AppError,
  audit,
  auditActor,
  db,
  policy,
  resolveCli,
  type JsonValue,
  type Principal,
} from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import {
  CUBE_LOAD_TIMEOUT_MS,
  CubeError,
  cubeAppError,
  load,
  meta,
  queryCubes,
  readsOthers,
  readsTranscripts,
  transcriptSessionIds,
  rowCount,
  securityContext,
  type CubeCaller,
} from "../cube-client.js";
import { cliPrincipal, defineRoute, org, webPrincipal, type RequestCtx } from "../route.js";

const loadBody = z.object({ query: z.record(z.string(), z.json()) });

const sqlAuthBody = z.object({ org: z.string().min(1), key: z.string().min(1) });

const member = z.looseObject({
  name: z.string(),
  meta: z.looseObject({ person_level: z.boolean().optional() }).nullish(),
});
const metaBody = z.looseObject({
  cubes: z.array(z.looseObject({ name: z.string(), dimensions: z.array(member), measures: z.array(member) })),
});

/** `/api/cube/*`: a key in `x-api-key` (a bearer token alone is 401), personal or service, with `analyze:read`. */
async function cliCaller(ctx: RequestCtx): Promise<CubeCaller> {
  if (ctx.req.headers["x-api-key"] === undefined) {
    throw AppError.coded(401, "unauthenticated", "x-api-key required");
  }
  let principal: Principal;
  try {
    principal = await cliPrincipal(ctx);
  } catch (e) {
    if (e instanceof AppError && e.status === 401) {
      throw AppError.coded(401, "unauthenticated", "invalid API key");
    }
    throw e;
  }
  if (
    (principal.kind !== "personal" && principal.kind !== "service") ||
    !principal.scopes.includes("analyze:read")
  ) {
    throw AppError.forbidden("API key lacks analyze:read");
  }
  return { principal, org: (await org(ctx)).org_id };
}

async function webCaller(ctx: RequestCtx): Promise<CubeCaller> {
  const principal = await webPrincipal(ctx);
  return { principal, org: (await org(ctx)).org_id };
}

/** Runs the query, audit-logs a read of other people's data after it succeeded, logs names, rows and duration. */
async function runLoad(
  ctx: RequestCtx,
  caller: CubeCaller,
  query: Record<string, JsonValue>,
): Promise<JsonValue> {
  const started = performance.now();
  let body: JsonValue;
  try {
    body = await load(ctx.stores, caller, query, CUBE_LOAD_TIMEOUT_MS);
  } catch (e) {
    if (e instanceof CubeError) {
      ctx.log.warn(
        { org_id: caller.org, cubes: queryCubes(query), kind: e.kind, detail: e.message },
        "cube load failed",
      );
      // an admin actor without an access window is restricted like a member: ask for the reason instead (PRV2)
      if (e.kind === "per_person_disabled" && policy.reasonRequired(caller.principal, caller.org, null)) {
        throw policy.reasonRequiredError();
      }
      throw cubeAppError(e);
    }
    throw e;
  }
  const cubes = queryCubes(query);
  const othersRead = readsOthers(query, caller.principal);
  const transcriptRead = readsTranscripts(query, caller.principal);
  if (othersRead || transcriptRead) {
    await db.withOrg(ctx.stores, caller.org, async (tx) => {
      const actor = auditActor(caller.principal);
      if (othersRead) {
        await audit.record(tx, caller.org, actor, "cube.person_query", cubes.join(","), { query });
      }
      if (transcriptRead) {
        // session ids and the cube only, never any transcript text (D41); the whole query when the ids are not a plain list
        const target = transcriptSessionIds(query);
        await audit.record(
          tx,
          caller.org,
          actor,
          "transcript.read",
          "public_v1_normalized_events",
          target.complete ? { session_ids: target.session_ids } : { session_ids: target.session_ids, query },
        );
      }
    });
  }
  ctx.log.info(
    { org_id: caller.org, cubes, rows: rowCount(body), duration_ms: Math.round(performance.now() - started) },
    "cube load",
  );
  return body;
}

/** Cube's metadata, trimmed: the CLI sees the `public_v1_*` cubes only, and a service key no person-level member. */
async function runMeta(
  ctx: RequestCtx,
  caller: CubeCaller,
  opts: { publicOnly: boolean },
): Promise<JsonValue | object> {
  let body: JsonValue;
  try {
    body = await meta(ctx.stores, caller);
  } catch (e) {
    if (e instanceof CubeError) {
      throw cubeAppError(e);
    }
    throw e;
  }
  const parsed = metaBody.safeParse(body);
  if (!parsed.success) {
    throw AppError.internal(new Error("unexpected Cube meta shape"));
  }
  const stripPerson = caller.principal.kind === "service";
  const keep = (m: z.infer<typeof member>): boolean => !(stripPerson && m.meta?.person_level === true);
  const cubes = parsed.data.cubes
    .filter((c) => !opts.publicOnly || c.name.startsWith("public_v1_"))
    .map((c) => ({ ...c, dimensions: c.dimensions.filter(keep), measures: c.measures.filter(keep) }));
  return { ...parsed.data, cubes };
}

export function routes(app: FastifyInstance): void {
  defineRoute(app, {
    method: "POST",
    url: "/api/cube/load",
    errorShape: "cli",
    schema: { body: loadBody },
    handler: async (ctx, { body }) => runLoad(ctx, await cliCaller(ctx), body.query),
  });
  defineRoute(app, {
    method: "GET",
    url: "/api/cube/meta",
    errorShape: "cli",
    handler: async (ctx) => runMeta(ctx, await cliCaller(ctx), { publicOnly: true }),
  });
  defineRoute(app, {
    method: "POST",
    url: "/v1/cube/load",
    errorShape: "api",
    schema: { body: loadBody },
    handler: async (ctx, { body }) => runLoad(ctx, await webCaller(ctx), body.query),
  });
  defineRoute(app, {
    method: "GET",
    url: "/v1/cube/meta",
    errorShape: "api",
    handler: async (ctx) => runMeta(ctx, await webCaller(ctx), { publicOnly: false }),
  });
  // Cube's SQL API login: the user is the org slug, the password an API key (personal `analyze:read`, or an org key
  // with `bi:read`); the answer is the security context `/api/cube/load` would sign for that key.
  defineRoute(app, {
    method: "POST",
    url: "/internal/cube/sql-auth",
    errorShape: "api",
    schema: { body: sqlAuthBody },
    handler: async (ctx, { body }) => {
      const denied = AppError.coded(401, "unauthenticated", "Incorrect user name or password");
      const row = await ctx.stores.pg
        .selectFrom("orgs")
        .select("id")
        .where("slug", "=", body.org)
        .executeTakeFirst();
      let principal: Principal;
      try {
        principal = await resolveCli(ctx.stores, { "x-api-key": body.key });
      } catch {
        throw denied;
      }
      if (row === undefined) {
        throw denied;
      }
      const scope = principal.kind === "personal" ? "analyze:read" : "bi:read";
      if (
        (principal.kind !== "personal" && principal.kind !== "service") ||
        principal.org_id !== row.id ||
        !principal.scopes.includes(scope)
      ) {
        throw denied;
      }
      return securityContext(ctx.stores, { principal, org: row.id });
    },
  });
}

export async function onStartup(): Promise<void> {
  await Promise.resolve();
}

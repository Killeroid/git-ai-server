// Owned by T17 (09 section 4.2): `GET /v1/sessions/:session_key/transcript`. Session only (the `webPrincipal`
// resolver). Transcripts are the most sensitive data in the product: only the session owner, the org's admins and a
// platform superuser read them (D41, 09 section 10 G34 item 10, TRN-004), whatever `per_person_views` says, and every
// read by someone other than the owner is audit-logged before any content is returned (TRN-005). Keep `routes` and
// `onStartup` exported. Never log `raw_json` (PRV-019).
import { audit, AppError, db, policy, type JsonValue, type Stores, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defineRoute, org, webPrincipal } from "../route.js";

const MAX_OFFSET = 4_294_967_295;

const params = z.object({ session_key: z.string().min(1).max(200) });
const query = z.object({
  limit: z.coerce.number().int().min(1).max(5000).default(2000),
  offset: z.coerce.number().int().min(0).max(MAX_OFFSET).default(0),
});

interface Transcript {
  session_key: string;
  agent: string;
  repo_url: string | null;
  owner_person_id: string | null;
  events: { event_ts: string; external_event_id: string; kind: string; raw_json: unknown }[];
}

const summaryRow = z.object({
  n: z.coerce.number(),
  owner: z.string().nullable(),
  agent: z.string(),
  repo_url: z.string(),
});

const eventRow = z.object({
  ms: z.coerce.number(),
  event_key: z.string(),
  excluded: z.number(),
  raw_json: z.string(),
});

/** The person a `note_sessions.human_author` (`Name <email>` or a bare email) names, through `person_emails`. */
async function ownerFromNotes(stores: Stores, org_id: Uuid, session_key: string): Promise<Uuid | null> {
  return db.withOrg(stores, org_id, async (tx) => {
    const note = await tx
      .selectFrom("note_sessions")
      .select("human_author")
      .where("org_id", "=", org_id)
      .where("session_key", "=", session_key)
      .where("human_author", "is not", null)
      .orderBy("created_at")
      .orderBy("commit_sha")
      .limit(1)
      .executeTakeFirst();
    const author = note?.human_author;
    if (author === null || author === undefined) {
      return null;
    }
    const email = (/<([^<>]*)>/.exec(author)?.[1] ?? author).trim().toLowerCase();
    const person = await tx
      .selectFrom("person_emails")
      .select("person_id")
      .where("email", "=", email)
      .executeTakeFirst();
    return person?.person_id ?? null;
  });
}

/** Parsed `raw_json`, or null when the row is excluded, empty or not valid JSON. */
function parseRaw(excluded: boolean, text: string): unknown {
  if (excluded || text === "") {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return null;
  }
}

const MAX_KIND = 64;

/** Claude lines carry `type` (`user`, `assistant`, `summary`, `system`, ...); anything else is `event`. The client chooses it, so it is cut at 64 characters. */
function kindOf(excluded: boolean, raw: unknown): string {
  if (excluded) {
    return "excluded";
  }
  if (typeof raw === "object" && raw !== null && "type" in raw && typeof raw.type === "string") {
    return raw.type.slice(0, MAX_KIND);
  }
  return "event";
}

export function routes(app: FastifyInstance): void {
  defineRoute(app, {
    method: "GET",
    url: "/v1/sessions/:session_key/transcript",
    errorShape: "api",
    schema: { params, query },
    handler: async (ctx, input) => {
      const p = await webPrincipal(ctx);
      const o = await org(ctx);
      const { stores } = ctx;
      const key = input.params.session_key;

      // the owner is the person on the session's events (the first person whose row was received, never the client's event_ts), else the notes' human author (TRN-006)
      const head = await stores.ch.query({
        query: `SELECT count() AS n,
                       argMinIf(person_id, tuple(received_at, person_id), person_id IS NOT NULL) AS owner,
                       anyIf(tool, tool != '') AS agent,
                       anyIf(repo_url, repo_url != '') AS repo_url
                FROM fact_session_events FINAL
                WHERE org_id = {org:UUID} AND session_id = {key:String}`,
        query_params: { org: o.org_id, key },
        format: "JSONEachRow",
      });
      const [first] = z.array(summaryRow).parse(await head.json());
      if (first === undefined || first.n === 0) {
        throw AppError.notFound("session not found");
      }
      const owner = first.owner ?? (await ownerFromNotes(stores, o.org_id, key));

      if (!policy.canReadTranscript(p, owner) || p.kind !== "user") {
        throw policy.transcriptDenial(p, o.org_id, owner);
      }
      if (owner !== p.person_id) {
        const details: JsonValue = { owner };
        await db.withOrg(stores, o.org_id, (tx) =>
          audit.record(tx, o.org_id, p.person_id, "transcript.read", key, details),
        );
      }

      const rows = await stores.ch.query({
        query: `SELECT toUnixTimestamp64Milli(event_ts) AS ms, event_key, excluded, raw_json
                FROM fact_session_events FINAL
                WHERE org_id = {org:UUID} AND session_id = {key:String}
                ORDER BY event_ts, event_key
                LIMIT {limit:UInt32} OFFSET {offset:UInt32}`,
        query_params: { org: o.org_id, key, limit: input.query.limit, offset: input.query.offset },
        format: "JSONEachRow",
      });
      const events = z.array(eventRow).parse(await rows.json());
      const body: Transcript = {
        session_key: key,
        agent: first.agent,
        repo_url: first.repo_url === "" ? null : first.repo_url,
        owner_person_id: owner,
        events: events.map((e) => {
          const excluded = e.excluded === 1;
          const raw = parseRaw(excluded, e.raw_json);
          return {
            event_ts: new Date(e.ms).toISOString(),
            external_event_id: e.event_key,
            kind: kindOf(excluded, raw),
            raw_json: raw,
          };
        }),
      };
      return { status: 200, body, headers: { "cache-control": "no-store" } };
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}

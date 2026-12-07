// Job `platform_rollup {}` (T47, 09 section 6.2, 10 G36 items 5 and 18; ORG-012). Deployment-level, hourly: computes the
// platform overview (M01, M03 and M31 of 07 per org, plus operational counts) over the last 30 days and caches it in the
// `cache` container as `platform/overview.json`. The api serves the default window from this file, filtered to the caller's
// scope (T47 `GET /v1/platform/overview`). Idempotent: every run replaces the file with a fresh computation.
// A metric Cube cannot answer (not configured, unreachable, no data) is null, never 0 (07 section 1).
import { db, jobs, sql, type Stores, type Uuid } from "@gitai/core";
import { SignJWT } from "jose";
import { z } from "zod";
import type { JobHandler } from "./types.js";

export const OVERVIEW_KEY = "platform/overview.json";
const WINDOW_DAYS = 30;
const DAY_MS = 86_400_000;
const CUBE_TIMEOUT_MS = 60_000;
const JWT_TTL_SECONDS = 300;
const cubeRows = z.object({ data: z.array(z.record(z.string(), z.unknown())) });

interface OrgEntry {
  org_id: Uuid;
  slug: string;
  name: string;
  m01_pct_ai: number | null;
  m03_coverage: number | null;
  m31_seat_cost_usd: number | null;
  members: number;
  repos: number;
  last_ingest_at: string | null;
}

/** Cube's date text: UTC, no zone. */
const cubeDate = (d: Date): string => d.toISOString().slice(0, 23);

function measure(row: Record<string, unknown> | undefined, name: string): number | null {
  const v = row?.[name];
  const n = typeof v === "number" ? v : typeof v === "string" ? Number(v) : Number.NaN;
  return v === null || v === undefined || !Number.isFinite(n) ? null : n;
}

/** The context Cube's `queryRewrite` reads (deploy/cube/cube.js): a platform caller who sees every person of one org. */
async function token(stores: Stores, org: Uuid): Promise<string | null> {
  const secret = stores.config.cube_api_secret;
  if (secret === null || stores.config.cube_url === null) {
    return null;
  }
  const seconds = Math.floor(stores.clock.now().getTime() / 1000);
  return new SignJWT({
    org_ids: [org],
    principal: "user",
    person_id: null,
    role: null,
    platform_role: "superuser",
    viewable_person_ids: null,
    can_read_transcripts: false,
    per_person_views: false,
    min_team_size: 1,
    scope_min_team_size: 1,
    unlanded_settle_days: 14,
    scopes: ["analyze:read"],
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuedAt(seconds)
    .setExpirationTime(seconds + JWT_TTL_SECONDS)
    .sign(new TextEncoder().encode(secret.reveal()));
}

/** One Cube query for one org; `null` when Cube cannot answer. Repeats on "Continue wait" until the timeout. */
async function cube(
  stores: Stores,
  org: Uuid,
  query: object,
): Promise<Record<string, unknown> | undefined | null> {
  const jwt = await token(stores, org);
  const base = stores.config.cube_url;
  if (jwt === null || base === null) {
    return null;
  }
  const started = performance.now();
  while (performance.now() - started < CUBE_TIMEOUT_MS) {
    try {
      const res = await fetch(`${base.replace(/\/+$/, "")}/cubejs-api/v1/load`, {
        method: "POST",
        headers: { authorization: jwt, "content-type": "application/json" },
        body: JSON.stringify({ query }),
        signal: AbortSignal.timeout(CUBE_TIMEOUT_MS),
      });
      const body: unknown = await res.json();
      if (res.ok) {
        return cubeRows.parse(body).data[0];
      }
      const error: unknown =
        typeof body === "object" && body !== null ? Reflect.get(body, "error") : undefined;
      if (error !== "Continue wait") {
        return null;
      }
    } catch {
      return null;
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 500));
  }
  return null;
}

async function metrics(
  stores: Stores,
  org: Uuid,
  now: Date,
): Promise<Pick<OrgEntry, "m01_pct_ai" | "m03_coverage" | "m31_seat_cost_usd">> {
  const dateRange = [cubeDate(new Date(now.getTime() - WINDOW_DAYS * DAY_MS)), cubeDate(now)];
  const commits = await cube(stores, org, {
    measures: ["Commits.ai_share_landed", "Commits.coverage_commits"],
    timeDimensions: [{ dimension: "Commits.landed_week", dateRange }],
  });
  const seats = await cube(stores, org, {
    measures: ["SeatCost.cost"],
    timeDimensions: [{ dimension: "SeatCost.month", dateRange }],
  });
  return {
    m01_pct_ai: measure(commits ?? undefined, "Commits.ai_share_landed"),
    m03_coverage: measure(commits ?? undefined, "Commits.coverage_commits"),
    m31_seat_cost_usd: measure(seats ?? undefined, "SeatCost.cost"),
  };
}

export const handler: JobHandler = {
  kind: "platform_rollup",
  async run(ctx, payload) {
    try {
      jobs.parsePayload(jobs.emptyPayload, payload);
    } catch {
      return { kind: "fail", reason: "invalid payload" };
    }
    const { stores } = ctx;
    const now = stores.clock.now();
    const rows = await db.withPlatform(stores, async (tx) => {
      const orgs = await tx.selectFrom("orgs").select(["id", "slug", "name"]).orderBy("slug").execute();
      const counts = await sql<{ org_id: Uuid; members: string; repos: string; last_ingest_at: Date | null }>`
        SELECT o.id AS org_id,
          (SELECT count(*) FROM org_memberships m WHERE m.org_id = o.id) AS members,
          (SELECT count(*) FROM repos r WHERE r.org_id = o.id AND r.active) AS repos,
          (SELECT max(b.received_at) FROM raw_batches b WHERE b.org_id = o.id AND b.held_for_person_id IS NULL) AS last_ingest_at
        FROM orgs o`.execute(tx);
      const byOrg = new Map(counts.rows.map((c) => [c.org_id, c]));
      return orgs.map((o) => ({ ...o, counts: byOrg.get(o.id) }));
    });
    const entries: OrgEntry[] = [];
    for (const o of rows) {
      entries.push({
        org_id: o.id,
        slug: o.slug,
        name: o.name,
        ...(await metrics(stores, o.id, now)),
        members: Number(o.counts?.members ?? 0),
        repos: Number(o.counts?.repos ?? 0),
        last_ingest_at: o.counts?.last_ingest_at?.toISOString() ?? null,
      });
    }
    await stores
      .blobContainer("cache")
      .put(OVERVIEW_KEY, Buffer.from(JSON.stringify({ computed_at: now.toISOString(), orgs: entries })), {
        content_type: "application/json",
      });
    ctx.log.info({ orgs: entries.length }, "platform_rollup done");
    return { kind: "done" };
  },
};

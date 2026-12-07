// Owned by T24 (09 section 6.2, scheduled every 900 s per org). `sweep {}`: late notes the event missed (ATT-013),
// `pending` past `untracked_grace_hours` becomes `untracked` (ATT-011), untracked commits are re-checked against the
// agent identities (ADM-003; never demoted), parked jobs past their deadline are re-queued (PLT-006), and repos not
// fetched for 6 hours get a catch-up `repo_sync` (GH-043). The late-note pass is bounded to commits landed (or
// recorded) within `late_note_reconcile_days` (review note T24-R3; an older commit's late note still arrives through
// `note_arrived`). The identity re-check covers every untracked commit when the org's effective identity set changed
// since the last sweep, else the same window (review note F2, docs/questions/T24-q3.md).
import { db, jobs, settings, type Stores, type Tx, type Uuid } from "@gitai/core";
import { sql } from "kysely";
import { z } from "zod";
import {
  ensureAgentIdentitiesSeeded,
  matchAgentIdentity,
  trackCommitsWithNotes,
  type ChangedCommit,
} from "../attribution.js";
import type { JobHandler } from "./types.js";

const HOUR_MS = 3_600_000;
const CATCH_UP_MS = 6 * HOUR_MS;
const BATCH = 500;
const DAY_MS = 86_400_000;
const trailersShape = z.array(z.tuple([z.string(), z.string()])).catch([]);

export const handler: JobHandler = {
  kind: "sweep",
  async run(ctx, payload) {
    if (!jobs.emptyPayload.safeParse(payload).success) {
      return { kind: "fail", reason: "invalid sweep payload" };
    }
    const org = ctx.job.org_id;
    if (org === null) {
      return { kind: "fail", reason: "sweep needs an org" };
    }
    const now = ctx.stores.clock.now();
    await ensureAgentIdentitiesSeeded(ctx.stores);
    const since = await db.withOrg(ctx.stores, org, async (tx) => {
      const days = await settings.value(tx, org, "late_note_reconcile_days", z.number().int().min(1));
      return new Date(now.getTime() - days * DAY_MS);
    });
    const counts = await db.withOrg(ctx.stores, org, async (tx) => {
      // late notes, also those uploaded under another org (09 section 10 G36 item 9); a note never changes automation
      const late = await trackCommitsWithNotes(tx, org, { since });
      const grace = await settings.value(tx, org, "untracked_grace_hours", z.number().int().nonnegative());
      const expired = await sql<ChangedCommit>`
        UPDATE repo_commits SET tracking = 'untracked', pending_since = NULL
        WHERE org_id = ${org} AND tracking = 'pending'
          AND pending_since < ${now}::timestamptz - make_interval(hours => ${grace}::int)
        RETURNING repo_id, commit_sha, landed`.execute(tx);
      await queueFacts(tx, org, [...late, ...expired.rows], now);
      const requeued = await jobs.requeueExpiredParked(tx, org, now);
      const stale = await tx
        .selectFrom("repos")
        .select("id")
        .where("active", "=", true)
        .where("archived", "=", false)
        .where((eb) =>
          eb.or([
            eb("last_fetched_at", "is", null),
            eb("last_fetched_at", "<", new Date(now.getTime() - CATCH_UP_MS)),
          ]),
        )
        .execute();
      for (const repo of stale) {
        await jobs.enqueue(tx, org, jobs.newJob.repoSync(repo.id), now);
      }
      return { late: late.length, untracked: expired.rows.length, requeued, catch_up: stale.length };
    });
    const identities = await identityFingerprint(ctx.stores, org);
    const changed = !(await seen(ctx.stores, org, identities));
    const reclassified = await recheckIdentities(ctx.stores, org, changed ? null : since, now);
    if (changed) {
      await remember(ctx.stores, org, identities, now);
    }
    ctx.log.info({ org_id: org, ...counts, reclassified }, "sweep");
    return { kind: "done" };
  },
};

async function queueFacts(tx: Tx, org: Uuid, rows: ChangedCommit[], now: Date): Promise<void> {
  for (const r of rows.filter((x) => x.landed)) {
    await jobs.enqueue(tx, org, jobs.newJob.attributionFact(r.repo_id, r.commit_sha), now);
  }
}

/**
 * `untracked` commits that now match an agent identity become `bot` or `automation` (ADM-003 AC2, SPECS 26.6 NC34),
 * landed or recorded since `since` (all when null), in batches of 500 ordered by `(repo_id, commit_sha)`. The identities are reloaded once per run (`bypass_cache`), so
 * an identity added a moment ago is seen; disabling or removing one never demotes a commit.
 */
/**
 * A digest of the org's effective identities (its own rows and the deployment rows it has not disabled, with their
 * `updated_at`): adding, editing, enabling or disabling any of them changes it.
 */
async function identityFingerprint(stores: Stores, org: Uuid): Promise<string> {
  return db.withOrg(stores, org, async (tx) => {
    const r = await sql<{ digest: string }>`
      SELECT md5(COALESCE(string_agg(ai.id::text || '@' || ai.updated_at::text, ',' ORDER BY ai.id), '')) AS digest
      FROM agent_identities ai
      WHERE ai.enabled AND (ai.org_id = ${org} OR (ai.org_id IS NULL AND NOT EXISTS (
        SELECT 1 FROM org_disabled_agent_identities d WHERE d.org_id = ${org} AND d.agent_identity_id = ai.id)))`.execute(
      tx,
    );
    return r.rows[0]?.digest ?? "";
  });
}

/**
 * The last identity set a sweep of `org` fully re-checked is kept as one deployment-level watermark row,
 * `facts_sync_watermarks` key `sweep:identities:<org>:<digest>` (no new table, docs/questions/T24-q3.md).
 */
const watermarkKey = (org: Uuid, digest: string): string => `sweep:identities:${org}:${digest}`;

async function seen(stores: Stores, org: Uuid, digest: string): Promise<boolean> {
  return db.withOrg(stores, org, async (tx) => {
    const row = await tx
      .selectFrom("facts_sync_watermarks")
      .select("table_name")
      .where("table_name", "=", watermarkKey(org, digest))
      .executeTakeFirst();
    return row !== undefined;
  });
}

async function remember(stores: Stores, org: Uuid, digest: string, now: Date): Promise<void> {
  await db.withOrg(stores, org, async (tx) => {
    await tx
      .deleteFrom("facts_sync_watermarks")
      .where("table_name", "like", `sweep:identities:${org}:%`)
      .execute();
    await tx
      .insertInto("facts_sync_watermarks")
      .values({ table_name: watermarkKey(org, digest), watermark: now })
      .execute();
  });
}

async function recheckIdentities(stores: Stores, org: Uuid, since: Date | null, now: Date): Promise<number> {
  let after: [string, string] = ["", ""];
  let changed = 0;
  let fresh = true;
  for (;;) {
    const [lastRepo, lastSha] = after;
    const batch = await db.withOrg(stores, org, (tx) =>
      tx
        .selectFrom("repo_commits")
        .select(["repo_id", "commit_sha", "author_email", "committer_email", "trailers"])
        .where("org_id", "=", org)
        .where("tracking", "=", "untracked")
        .where(
          since === null ? sql<boolean>`true` : sql<boolean>`COALESCE(landed_at, created_at) >= ${since}`,
        )
        .where(sql<boolean>`(repo_id::text, commit_sha) > (${lastRepo}, ${lastSha})`)
        .orderBy(sql`repo_id::text`)
        .orderBy("commit_sha")
        .limit(BATCH)
        .execute(),
    );
    const updates: { row: (typeof batch)[number]; tracking: "bot" | "automation"; agent: string | null }[] =
      [];
    for (const row of batch) {
      const match = await matchAgentIdentity(
        stores,
        org,
        row.author_email ?? "",
        row.committer_email ?? "",
        trailersShape.parse(row.trailers),
        { bypass_cache: fresh },
      );
      fresh = false;
      if (match !== null) {
        updates.push({
          row,
          tracking: match.kind,
          agent: match.kind === "bot" ? match.agent : null,
        });
      }
    }
    if (updates.length > 0) {
      changed += await db.withOrg(stores, org, async (tx) => {
        const rows: ChangedCommit[] = [];
        for (const u of updates) {
          const r = await sql<ChangedCommit>`
            UPDATE repo_commits SET tracking = ${u.tracking}, bot_identity = ${u.agent}
            WHERE org_id = ${org} AND repo_id = ${u.row.repo_id} AND commit_sha = ${u.row.commit_sha}
              AND tracking = 'untracked'
            RETURNING repo_id, commit_sha, landed`.execute(tx);
          rows.push(...r.rows);
        }
        await queueFacts(tx, org, rows, now);
        return rows.length;
      });
    }
    const last = batch.at(-1);
    if (last === undefined || batch.length < BATCH) {
      return changed;
    }
    after = [last.repo_id, last.commit_sha];
  }
}

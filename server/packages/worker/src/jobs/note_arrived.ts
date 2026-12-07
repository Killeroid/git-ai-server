// Owned by T24 (09 section 6.2). `note_arrived {commit_sha}`, enqueued by T14 for the uploader's org and every org whose
// `repo_commits` hold the SHA (09 section 10 G36 item 9); it runs in its own org. A note wins over `pending`,
// `untracked`, `bot` and `merge` in every repo (ATT-013, ATT-014; never over `automation`, SPECS 26.7), the facts are
// recomputed (ATT-020), parked jobs waiting on the note wake, and a first note of a commit in a recently squash- or
// rebase-merged PR re-runs its reconciliation (REC-021, 09 section 10 G28 item 4).
import { db, jobs, settings } from "@gitai/core";
import { sql } from "kysely";
import { z } from "zod";
import type { JobHandler } from "./types.js";

export const handler: JobHandler = {
  kind: "note_arrived",
  async run(ctx, payload) {
    const parsed = jobs.noteArrivedPayload.safeParse(payload);
    if (!parsed.success) {
      return { kind: "fail", reason: "invalid note_arrived payload" };
    }
    const org = ctx.job.org_id;
    if (org === null) {
      return { kind: "fail", reason: "note_arrived needs an org" };
    }
    const sha = parsed.data.commit_sha;
    const now = ctx.stores.clock.now();
    const result = await db.withOrg(ctx.stores, org, async (tx) => {
      const hit = await sql<{ source: string | null; version: number | null; parse_status: string | null }>`
        SELECT h.source, h.version, h.parse_status FROM note_for_commit(${org}::uuid, ${sha}) h`.execute(tx);
      const note = hit.rows[0];
      if (note === undefined || note.source === null) {
        // no note this org can read (a stale job): nothing changes
        return { tracked: 0, facts: 0, woken: 0, reconcile: 0 };
      }
      // a note whose parse failed counts as absent: it never makes a commit tracked (review note T24-R4, D10)
      const usable = note.parse_status !== "failed";
      const source = note.source === "server_reconcile" ? "server" : "client";
      const updated = usable
        ? await sql<{ repo_id: string }>`
            UPDATE repo_commits SET tracking = 'tracked', tracking_source = ${source}, bot_identity = NULL,
                pending_since = NULL
            WHERE org_id = ${org} AND commit_sha = ${sha}
              AND tracking IN ('tracked', 'pending', 'untracked', 'bot', 'merge')
              AND (tracking, tracking_source, bot_identity, pending_since)
                  IS DISTINCT FROM ('tracked', ${source}, NULL::text, NULL::timestamptz)
            RETURNING repo_id`.execute(tx)
        : { rows: [] };
      // every landed tracked row is recomputed, also when only the note version changed (ATT-020); a queued
      // attribution_fact for the commit is not duplicated (dedupe key)
      const landed = await tx
        .selectFrom("repo_commits")
        .select("repo_id")
        .where("org_id", "=", org)
        .where("commit_sha", "=", sha)
        .where("landed", "=", true)
        .where("tracking", "=", "tracked")
        .execute();
      for (const r of landed) {
        await jobs.enqueue(tx, org, jobs.newJob.attributionFact(r.repo_id, sha), now);
      }
      const facts = landed.length;
      const woken = await jobs.wake(tx, org, `note:${sha}`, now);
      // REC-021: only the commit's first note (its note has a single version; a new version of an existing note never)
      let reconcile = 0;
      if (usable && note.version === 1) {
        const days = await settings.value(tx, org, "late_note_reconcile_days", z.number().int().min(1));
        const prs = await sql<{ id: string }>`
          SELECT DISTINCT pr.id FROM pull_requests pr
          JOIN pr_commits pc ON pc.org_id = pr.org_id AND pc.pr_id = pr.id
          WHERE pr.org_id = ${org} AND pc.commit_sha = ${sha} AND pr.state = 'merged'
            AND pr.merge_method IN ('squash', 'rebase')
            AND pr.merged_at >= ${now}::timestamptz - make_interval(days => ${days}::int)`.execute(tx);
        for (const pr of prs.rows) {
          await jobs.enqueue(tx, org, jobs.newJob.reconcileMerge(pr.id), now);
          reconcile += 1;
        }
      }
      return { tracked: updated.rows.length, facts, woken, reconcile };
    });
    ctx.log.info({ org_id: org, commit_sha: sha, ...result }, "note arrived");
    return { kind: "done" };
  },
};

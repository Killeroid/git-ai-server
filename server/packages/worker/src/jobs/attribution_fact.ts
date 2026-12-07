// Owned by T24 (09 section 6.2). `attribution_fact {repo_id, commit_sha}`: rewrites one landed commit's rows in
// ClickHouse `fact_landed_attribution`, the only source of % AI (D37, 07 M01 to M05). One row per origin kind,
// session, agent and model with summed lines and SLOC; `pending`, `merge`, `automation` and un-landed commits get none
// (09 section 10 D3). Delete then insert, so a recomputation leaves only the new rows (ATT-020).
import { defaultIgnorePatterns } from "@gitai/compat";
import { AppError, ch, db, jobs, type Stores, type Tx, type Uuid } from "@gitai/core";
import type { Mirror } from "@gitai/gitops";
import { sql } from "kysely";
import { classifyByClass, sloc, type ClassifiedLine } from "../attribution.js";
import { ensureFresh } from "../mirrors.js";
import type { JobHandler } from "./types.js";

const MIRROR_MAX_AGE_MS = 3_600_000;
const FACT_CLASSES = new Set(["tracked", "bot", "untracked"]);

export const handler: JobHandler = {
  kind: "attribution_fact",
  async run(ctx, payload) {
    const parsed = jobs.attributionFactPayload.safeParse(payload);
    if (!parsed.success) {
      return { kind: "fail", reason: "invalid attribution_fact payload" };
    }
    const org = ctx.job.org_id;
    if (org === null) {
      return { kind: "fail", reason: "attribution_fact needs an org" };
    }
    const { repo_id, commit_sha } = parsed.data;
    const row = await db.withOrg(ctx.stores, org, (tx) =>
      tx
        .selectFrom("repo_commits")
        .select(["tracking", "bot_identity", "landed", "landed_at", "parent_count", "author_person_id"])
        .where("org_id", "=", org)
        .where("repo_id", "=", repo_id)
        .where("commit_sha", "=", commit_sha)
        .executeTakeFirst(),
    );
    if (row === undefined || !row.landed || row.landed_at === null || !FACT_CLASSES.has(row.tracking)) {
      await deleteFacts(ctx.stores, org, repo_id, commit_sha);
      ctx.log.info({ org_id: org, repo_id, commit_sha, rows: 0 }, "attribution facts removed");
      return { kind: "done" };
    }
    let mirror: Mirror;
    try {
      mirror = await ensureFresh(ctx, repo_id, commit_sha, MIRROR_MAX_AGE_MS);
    } catch (e) {
      if (e instanceof AppError && e.kind === "not_found") {
        return { kind: "retry", after_ms: 30_000, reason: "attribution_fact: commit not in the mirror yet" };
      }
      throw e;
    }
    const patterns = defaultIgnorePatterns();
    const parents = row.parent_count ?? (await mirror.commitInfo(commit_sha)).parents.length;
    const files =
      parents >= 2
        ? await mirror.combinedAddedLines(commit_sha, patterns)
        : await mirror.addedLines(commit_sha, patterns);
    const { origins, pr_id } = await db.withOrg(ctx.stores, org, async (tx) => ({
      origins: await classifyByClass(tx, org, commit_sha, row.tracking, row.bot_identity, files),
      pr_id: await prOf(tx, org, repo_id, commit_sha),
    }));
    const isSloc = await slocLines(
      mirror,
      commit_sha,
      files.map((f) => f.path),
    );
    const now = ctx.stores.clock.now();
    const groups = new Map<string, Record<string, unknown> & { lines: number; sloc: number }>();
    for (const o of origins) {
      const ai = o.origin.kind === "ai" ? o.origin : { session_key: "", agent: "", model: "" };
      const key = [o.origin.kind, ai.session_key, ai.agent, ai.model].join("\0");
      const g = groups.get(key) ?? {
        org_id: org,
        repo_id,
        commit_sha,
        landed_at: row.landed_at.toISOString(),
        pr_id,
        commit_class: row.tracking,
        author_person_id: row.author_person_id,
        origin_kind: o.origin.kind,
        session_key: ai.session_key,
        agent: ai.agent,
        model: ai.model,
        lines: 0,
        sloc: 0,
        computed_at: now.toISOString(),
      };
      g.lines += 1;
      g.sloc += isSloc(o) ? 1 : 0;
      groups.set(key, g);
    }
    await deleteFacts(ctx.stores, org, repo_id, commit_sha);
    if (groups.size > 0) {
      await ch.insertRows(ctx.stores, "fact_landed_attribution", [...groups.values()]);
    }
    ctx.log.info(
      { org_id: org, repo_id, commit_sha, rows: groups.size, lines: origins.length },
      "attribution facts",
    );
    return { kind: "done" };
  },
};

const COMMIT_ROWS = "org_id = {org:UUID} AND repo_id = {repo:UUID} AND commit_sha = {sha:String}";

/** Lightweight DELETE of the commit's rows, skipped when it has none (a first computation, review note T24-R6). */
async function deleteFacts(
  stores: Pick<Stores, "ch">,
  org: Uuid,
  repo_id: Uuid,
  commit_sha: string,
): Promise<void> {
  const params = { org, repo: repo_id, sha: commit_sha };
  const found = await stores.ch.query({
    query: `SELECT 1 AS found FROM fact_landed_attribution WHERE ${COMMIT_ROWS} LIMIT 1`,
    query_params: params,
    format: "JSONEachRow",
  });
  if ((await found.json()).length > 0) {
    await ch.exec(stores, `DELETE FROM fact_landed_attribution WHERE ${COMMIT_ROWS}`, params);
  }
}

/** The PR that landed the commit (`pr_landed_commits`, written by T33), else a merged PR of the repo holding it. */
async function prOf(tx: Tx, org: Uuid, repo_id: Uuid, sha: string): Promise<Uuid | null> {
  const r = await sql<{ pr_id: Uuid }>`
    (SELECT plc.pr_id FROM pr_landed_commits plc JOIN pull_requests pr ON pr.id = plc.pr_id
     WHERE plc.org_id = ${org} AND plc.commit_sha = ${sha} AND pr.repo_id = ${repo_id}
     ORDER BY pr.merged_at NULLS LAST, pr.id LIMIT 1)
    UNION ALL
    (SELECT pr.id FROM pull_requests pr JOIN pr_commits pc ON pc.org_id = pr.org_id AND pc.pr_id = pr.id
     WHERE pr.org_id = ${org} AND pr.repo_id = ${repo_id} AND pc.commit_sha = ${sha} AND pr.state = 'merged'
     ORDER BY pr.merged_at NULLS LAST, pr.id LIMIT 1)
    LIMIT 1`.execute(tx);
  return r.rows[0]?.pr_id ?? null;
}

/** Reads each touched file at the commit once (UTF-8) and answers whether a classified line is a source line. */
async function slocLines(
  mirror: Mirror,
  sha: string,
  paths: string[],
): Promise<(line: ClassifiedLine) => boolean> {
  const texts = new Map<string, string[]>();
  for (const path of paths) {
    const content = await mirror.fileContent(sha, path);
    texts.set(path, content === null ? [] : content.toString("utf8").split("\n"));
  }
  return (l) => sloc(texts.get(l.path)?.[l.line - 1] ?? "");
}

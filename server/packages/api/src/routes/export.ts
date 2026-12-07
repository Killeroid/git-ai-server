// Owned by T36 (09 section 10 G40 item 6; SPECS DSH-032, PRV-005). `GET /v1/export/{dataset}.csv?from&to&team_id&repo_id`:
// bulk export of `prs`, `commits`, `sessions`, `costs` or `coverage`, streamed (never built in memory) and capped at
// 1,000,000 rows. Only org admins and platform superusers and analysts with data access may call it (the people who
// see everyone, `policy.viewablePeople` = all); person columns are therefore always allowed for the caller, and the
// export is audit-logged. Never transcript text: no dataset reads `fact_session_events.raw_json`.
// Keep `routes` and `onStartup` exported.
import { Readable } from "node:stream";
import { AppError, audit, db, personId, policy, type Stores, type Tx, type Uuid } from "@gitai/core";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { defineRoute, org, webPrincipal } from "../route.js";

/** At most this many data rows leave in one export (09 section 10 G40 item 6). */
export const EXPORT_ROW_CAP = 1_000_000;
const PAGE = 2000;
const DATASETS = ["prs", "commits", "sessions", "costs", "coverage"] as const;
type Dataset = (typeof DATASETS)[number];

const params = z.object({ dataset: z.enum(DATASETS) });
const query = z.object({
  from: z.iso.datetime({ offset: true }).optional(),
  to: z.iso.datetime({ offset: true }).optional(),
  team_id: z.uuid().optional(),
  repo_id: z.uuid().optional(),
});
type Filters = z.infer<typeof query>;

type Cell = string | number | boolean | null | Date | undefined;
type Row = Record<string, Cell>;

// ---- CSV -------------------------------------------------------------------------------------------------------------

/**
 * One CSV field (RFC 4180). A text cell that a spreadsheet would read as a formula (starts with `=`, `+`, `-`, `@`, tab or
 * CR) gets a leading `'`; PR titles come from GitHub users, so they are not trusted.
 */
export function csvCell(v: Cell): string {
  if (v === null || v === undefined) {
    return "";
  }
  if (v instanceof Date) {
    return v.toISOString();
  }
  if (typeof v === "number" || typeof v === "boolean") {
    return String(v);
  }
  const text = /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

export const csvLine = (cells: readonly Cell[]): string => `${cells.map(csvCell).join(",")}\r\n`;

// ---- datasets --------------------------------------------------------------------------------------------------------

export interface Source {
  columns: string[];
  rows(): AsyncGenerator<Row>;
}

const chTime = (iso: string): string => new Date(iso).toISOString().replace("T", " ").replace("Z", "");

/** The people of a team and its sub-teams (up to 5 levels, cycle safe): the `team_id` filter of person-level datasets. */
async function teamPeople(tx: Tx, org_id: Uuid, team: Uuid): Promise<Uuid[]> {
  const teams = await tx
    .selectFrom("teams")
    .select(["id", "parent_team_id"])
    .where("org_id", "=", org_id)
    .execute();
  const tree = new Set<Uuid>([team]);
  for (let grew = true; grew;) {
    grew = false;
    for (const t of teams) {
      if (t.parent_team_id !== null && tree.has(t.parent_team_id) && !tree.has(t.id)) {
        tree.add(t.id);
        grew = true;
      }
    }
  }
  const members = await tx
    .selectFrom("team_members")
    .select("person_id")
    .distinct()
    .where("org_id", "=", org_id)
    .where("team_id", "in", [...tree])
    .execute();
  return members.map((m) => m.person_id);
}

/** Streams the rows of a ClickHouse query (JSONEachRow), one at a time. */
async function* chRows(
  stores: Stores,
  text: string,
  params: Record<string, unknown>,
): AsyncGenerator<Record<string, Cell>> {
  // the queries alias columns to their own names (`toString(repo_id) AS repo_id`): filters must keep meaning the column
  const res = await stores.ch.query({
    query: text,
    query_params: params,
    format: "JSONEachRow",
    clickhouse_settings: { prefer_column_name_to_alias: 1 },
  });
  for await (const batch of res.stream<Record<string, Cell>>()) {
    for (const row of batch) {
      yield row.json();
    }
  }
}

/** The optional filters as ` AND ...` conditions of a ClickHouse query (the caller adds the org condition). */
function chWhere(
  f: Filters,
  time: string,
  people: Uuid[] | null,
  person: string,
): { where: string; params: Record<string, unknown> } {
  const parts: string[] = [];
  const params: Record<string, unknown> = {};
  if (f.from !== undefined) {
    parts.push(`${time} >= toDateTime64({from:String}, 3, 'UTC')`);
    params.from = chTime(f.from);
  }
  if (f.to !== undefined) {
    parts.push(`${time} < toDateTime64({to:String}, 3, 'UTC')`);
    params.to = chTime(f.to);
  }
  if (people !== null) {
    parts.push(`${person} IN {people:Array(UUID)}`);
    params.people = people;
  }
  return { where: parts.map((c) => ` AND ${c}`).join(""), params };
}

function prsSource(stores: Stores, org_id: Uuid, f: Filters, people: Uuid[] | null): Source {
  return {
    columns: [
      "pr_id",
      "repo_id",
      "repo",
      "number",
      "title",
      "state",
      "merge_method",
      "draft",
      "opened_at",
      "merged_at",
      "closed_at",
      "additions",
      "deletions",
      "ai_share_landed",
      "landed_lines",
      "landed_ai_lines",
      "author_person_id",
    ],
    async *rows() {
      let after: Uuid | null = null;
      for (;;) {
        const page = await db.withOrg(stores, org_id, (tx) => {
          let q = tx
            .selectFrom("pull_requests as p")
            .innerJoin("repos as r", (j) =>
              j.onRef("r.id", "=", "p.repo_id").onRef("r.org_id", "=", "p.org_id"),
            )
            .select([
              "p.id",
              "p.repo_id",
              "r.full_name",
              "p.number",
              "p.title",
              "p.state",
              "p.merge_method",
              "p.draft",
              "p.opened_at",
              "p.merged_at",
              "p.closed_at",
              "p.additions",
              "p.deletions",
              "p.ai_share_landed",
              "p.landed_lines",
              "p.landed_ai_lines",
              "p.author_person_id",
            ])
            .where("p.org_id", "=", org_id)
            .orderBy("p.id")
            .limit(PAGE);
          if (after !== null) {
            q = q.where("p.id", ">", after);
          }
          if (f.repo_id !== undefined) {
            q = q.where("p.repo_id", "=", f.repo_id);
          }
          if (f.from !== undefined) {
            q = q.where("p.opened_at", ">=", new Date(f.from));
          }
          if (f.to !== undefined) {
            q = q.where("p.opened_at", "<", new Date(f.to));
          }
          if (people !== null) {
            q = q.where("p.author_person_id", "in", people.length === 0 ? [org_id] : people);
          }
          return q.execute();
        });
        for (const r of page) {
          yield {
            pr_id: r.id,
            repo_id: r.repo_id,
            repo: r.full_name,
            number: r.number,
            title: r.title,
            state: r.state,
            merge_method: r.merge_method,
            draft: r.draft,
            opened_at: r.opened_at,
            merged_at: r.merged_at,
            closed_at: r.closed_at,
            additions: r.additions,
            deletions: r.deletions,
            ai_share_landed: r.ai_share_landed,
            landed_lines: r.landed_lines,
            landed_ai_lines: r.landed_ai_lines,
            author_person_id: r.author_person_id,
          };
        }
        const last = page.at(-1);
        if (page.length < PAGE || last === undefined) {
          return;
        }
        after = last.id;
      }
    },
  };
}

function commitsSource(stores: Stores, org_id: Uuid, f: Filters, people: Uuid[] | null): Source {
  const { where, params } = chWhere(f, "landed_at", people, "author_person_id");
  const repo = f.repo_id === undefined ? "" : " AND repo_id = {repo:UUID}";
  return {
    columns: [
      "repo_id",
      "commit_sha",
      "commit_class",
      "landed_at",
      "ai_lines",
      "human_lines",
      "untracked_lines",
      "author_person_id",
    ],
    rows: () =>
      chRows(
        stores,
        `SELECT toString(repo_id) AS repo_id, commit_sha, commit_class, toString(landed_at) AS landed_at,
                sumIf(lines, origin_kind = 'ai') AS ai_lines, sumIf(lines, origin_kind = 'human') AS human_lines,
                sumIf(lines, origin_kind = 'untracked') AS untracked_lines, toString(author_person_id) AS author_person_id
         FROM fact_landed_attribution FINAL WHERE org_id = {org:UUID}${where}${repo}
         GROUP BY repo_id, commit_sha, commit_class, landed_at, author_person_id
         ORDER BY landed_at, repo_id, commit_sha LIMIT ${String(EXPORT_ROW_CAP + 1)}`,
        { org: org_id, ...params, ...(f.repo_id === undefined ? {} : { repo: f.repo_id }) },
      ),
  };
}

async function repoUrl(stores: Stores, org_id: Uuid, repo_id: Uuid): Promise<string> {
  const r = await db.withOrg(stores, org_id, (tx) =>
    tx
      .selectFrom("repos")
      .select("url_normalized")
      .where("org_id", "=", org_id)
      .where("id", "=", repo_id)
      .executeTakeFirst(),
  );
  return r?.url_normalized ?? "";
}

function sessionsSource(
  stores: Stores,
  org_id: Uuid,
  f: Filters,
  people: Uuid[] | null,
  url: string | null,
): Source {
  const { where, params } = chWhere(f, "s.start_time", people, "s.person_id");
  return {
    columns: [
      "session_id",
      "agent",
      "repo_url",
      "start_time",
      "end_time",
      "committed_lines",
      "merged_lines",
      "person_id",
    ],
    rows: () =>
      chRows(
        stores,
        `SELECT s.session_id AS session_id, s.agent AS agent, s.repo_url AS repo_url, toString(s.start_time) AS start_time,
                toString(s.end_time) AS end_time, l.committed_lines AS committed_lines, l.merged_lines AS merged_lines,
                toString(s.person_id) AS person_id
         FROM (SELECT * FROM v_sessions WHERE org_id = {org:UUID}) AS s
         LEFT JOIN (SELECT * FROM v_session_lines WHERE org_id = {org:UUID}) AS l ON l.session_id = s.session_id
         WHERE 1${where}${url === null ? "" : " AND s.repo_url = {url:String}"}
         ORDER BY s.start_time, s.session_id LIMIT ${String(EXPORT_ROW_CAP + 1)}`,
        { org: org_id, ...params, ...(url === null ? {} : { url }) },
      ),
  };
}

function costsSource(stores: Stores, org_id: Uuid, f: Filters, people: Uuid[] | null): Source {
  const { where, params } = chWhere(f, "last_ts", people, "person_id");
  const repo =
    f.repo_id === undefined
      ? ""
      : " AND session_key IN (SELECT session_key FROM fact_commit_cost FINAL WHERE org_id = {org:UUID} AND repo_id = {repo:UUID})";
  return {
    columns: [
      "session_key",
      "tool",
      "model",
      "api_equivalent_cost_usd",
      "input_tokens",
      "output_tokens",
      "cache_read_tokens",
      "cache_creation_tokens",
      "first_ts",
      "last_ts",
      "person_id",
    ],
    rows: () =>
      chRows(
        stores,
        `SELECT session_key, tool, model, cost_usd AS api_equivalent_cost_usd, input_tokens, output_tokens, cache_read_tokens,
                cache_creation_tokens, toString(first_ts) AS first_ts, toString(last_ts) AS last_ts, toString(person_id) AS person_id
         FROM fact_session_cost FINAL WHERE org_id = {org:UUID}${where}${repo} ORDER BY last_ts, session_key, model LIMIT ${String(EXPORT_ROW_CAP + 1)}`,
        { org: org_id, ...params, ...(f.repo_id === undefined ? {} : { repo: f.repo_id }) },
      ),
  };
}

/** Landed commits per repo and tracking class (`CoverageRow` of 09 section 4.4, scope `repo`). */
function coverageSource(stores: Stores, org_id: Uuid, f: Filters, people: Uuid[] | null): Source {
  return {
    columns: ["scope", "id", "name", "tracked", "bot", "untracked", "pending", "coverage"],
    async *rows() {
      const found = await db.withOrg(stores, org_id, (tx) =>
        tx
          .selectFrom("repo_commits as c")
          .innerJoin("repos as r", (j) =>
            j.onRef("r.id", "=", "c.repo_id").onRef("r.org_id", "=", "c.org_id"),
          )
          .select(["r.id", "r.full_name", "c.tracking"])
          .select((eb) => eb.fn.countAll<string>().as("n"))
          .where("c.org_id", "=", org_id)
          .where("c.landed", "=", true)
          .$if(f.repo_id !== undefined, (q) => q.where("c.repo_id", "=", f.repo_id ?? org_id))
          .$if(f.from !== undefined, (q) => q.where("c.landed_at", ">=", new Date(f.from ?? 0)))
          .$if(f.to !== undefined, (q) => q.where("c.landed_at", "<", new Date(f.to ?? 0)))
          .$if(people !== null, (q) =>
            q.where("c.author_person_id", "in", (people ?? []).length === 0 ? [org_id] : (people ?? [])),
          )
          .groupBy(["r.id", "r.full_name", "c.tracking"])
          .execute(),
      );
      const repos = new Map<Uuid, { name: string; counts: Map<string, number> }>();
      for (const r of found) {
        const entry = repos.get(r.id) ?? { name: r.full_name, counts: new Map<string, number>() };
        entry.counts.set(r.tracking, Number(r.n));
        repos.set(r.id, entry);
      }
      for (const [id, { name, counts }] of [...repos].sort(([, a], [, b]) => a.name.localeCompare(b.name))) {
        const n = (k: string): number => counts.get(k) ?? 0;
        const denominator = n("tracked") + n("bot") + n("untracked");
        yield {
          scope: "repo",
          id,
          name,
          tracked: n("tracked"),
          bot: n("bot"),
          untracked: n("untracked"),
          pending: n("pending"),
          coverage: denominator === 0 ? null : (n("tracked") + n("bot")) / denominator,
        };
      }
    },
  };
}

export async function sourceFor(
  stores: Stores,
  org_id: Uuid,
  dataset: Dataset,
  f: Filters,
  people: Uuid[] | null,
): Promise<Source> {
  switch (dataset) {
    case "prs":
      return prsSource(stores, org_id, f, people);
    case "commits":
      return commitsSource(stores, org_id, f, people);
    case "sessions":
      return sessionsSource(
        stores,
        org_id,
        f,
        people,
        f.repo_id === undefined ? null : await repoUrl(stores, org_id, f.repo_id),
      );
    case "costs":
      return costsSource(stores, org_id, f, people);
    case "coverage":
      return coverageSource(stores, org_id, f, people);
  }
}

/** The first cell of the last line of an export that stopped at the row cap, so a client can tell it from a complete file. */
export const TRUNCATED_MARKER = "#export-truncated";

export interface ExportDone {
  rows: number;
  truncated: boolean;
  error: boolean;
}

/**
 * The CSV text of a source, header first, at most `EXPORT_ROW_CAP` data rows. When more rows exist the last line is
 * `#export-truncated,row cap of N reached`. A failing source throws after `onDone({ error: true })`, which destroys the
 * response stream (an aborted transfer, never a valid short file). `onDone` runs once, at the end or on the error.
 */
export async function* csv(
  source: Source,
  onDone: (done: ExportDone) => void | Promise<void>,
): AsyncGenerator<string> {
  let rows = 0;
  let truncated = false;
  try {
    yield csvLine(source.columns);
    for await (const row of source.rows()) {
      if (rows >= EXPORT_ROW_CAP) {
        truncated = true;
        yield csvLine([TRUNCATED_MARKER, `row cap of ${String(EXPORT_ROW_CAP)} reached`]);
        break;
      }
      rows += 1;
      yield csvLine(source.columns.map((c) => row[c]));
    }
  } catch (e) {
    await onDone({ rows, truncated, error: true });
    throw e;
  }
  await onDone({ rows, truncated, error: false });
}

/** `openSource` is the way a dataset is read; a test passes one that fails mid-stream. */
export function routes(
  app: FastifyInstance,
  _state?: unknown,
  openSource: typeof sourceFor = sourceFor,
): void {
  defineRoute(app, {
    method: "GET",
    url: "/v1/export/:dataset.csv",
    errorShape: "api",
    schema: { params, query },
    handler: async (ctx, { params: p, query: f }) => {
      const principal = await webPrincipal(ctx);
      const o = await org(ctx);
      const { stores } = ctx;
      const { people } = await db.withOrg(stores, o.org_id, async (tx) => {
        // admins and platform superusers and analysts only: the callers who see every person (G34 item 10)
        if ((await policy.viewablePeople(tx, o.org_id, principal)).kind !== "all") {
          throw policy.denial(
            principal,
            o.org_id,
            AppError.forbidden("exports are for org admins and platform superusers and analysts"),
          );
        }
        await audit.record(tx, o.org_id, personId(principal), "export.csv", p.dataset, {
          dataset: p.dataset,
          from: f.from ?? null,
          to: f.to ?? null,
          team_id: f.team_id ?? null,
          repo_id: f.repo_id ?? null,
          person_columns: true,
        });
        return { people: f.team_id === undefined ? null : await teamPeople(tx, o.org_id, f.team_id) };
      });
      const source = await openSource(stores, o.org_id, p.dataset, f, people);
      const started = performance.now();
      const body = Readable.from(
        csv(source, async (done) => {
          ctx.log.info(
            {
              org_id: o.org_id,
              dataset: p.dataset,
              ...done,
              duration_ms: Math.round(performance.now() - started),
            },
            "export finished",
          );
          try {
            await db.withOrg(stores, o.org_id, (tx) =>
              audit.record(tx, o.org_id, personId(principal), "export.csv.done", p.dataset, { ...done }),
            );
          } catch (e) {
            ctx.log.error(
              { org_id: o.org_id, dataset: p.dataset, err: e },
              "export audit of the result failed",
            );
          }
        }),
      );
      return {
        status: 200,
        body,
        headers: {
          "content-type": "text/csv; charset=utf-8",
          "content-disposition": `attachment; filename="${p.dataset}.csv"`,
          "cache-control": "no-store",
          "x-content-type-options": "nosniff",
          // declared up front: a file that stops at the cap ends with a `#export-truncated` line
          "x-export-limit": String(EXPORT_ROW_CAP),
        },
      };
    },
  });
}

export function onStartup(): Promise<void> {
  return Promise.resolve();
}

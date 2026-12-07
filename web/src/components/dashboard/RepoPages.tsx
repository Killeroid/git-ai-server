"use client";

import Link from "next/link";
import { Suspense } from "react";
import { apiGet } from "@/lib/api";
import { loadCube, num, prRepoQuery, repoShareQuery, type PrListItem, type RepoItem } from "@/lib/metrics";
import { CoverageBadge } from "./CoverageBadge";
import { DataTable } from "./DataTable";
import { formatValue } from "./MetricTile";
import { Overview } from "./Overview";
import { PrTable, type PrExtra } from "./PrTable";
import { RangePicker, Show, useLoad, useRange, useThreshold } from "./useDashboard";
import styles from "./dashboard.module.css";

type Prs = { prs: PrListItem[]; next_cursor: string | null };

const PAGE = 200;
const MAX_PAGES = 5;

/** Pages through `/v1/prs` (newest first) up to `MAX_PAGES` pages; `more` says the list was cut. */
export async function listPrs(filters: {
  state?: string;
  repo_id?: string;
}): Promise<{ items: PrListItem[]; more: boolean }> {
  const items: PrListItem[] = [];
  let cursor: string | null = null;
  for (let page = 0; page < MAX_PAGES; page += 1) {
    const params = new URLSearchParams({ limit: String(PAGE) });
    if (filters.state !== undefined && filters.state !== "") {
      params.set("state", filters.state);
    }
    if (filters.repo_id !== undefined && filters.repo_id !== "") {
      params.set("repo_id", filters.repo_id);
    }
    if (cursor !== null) {
      params.set("cursor", cursor);
    }
    const res: Prs = await apiGet<Prs>(`/v1/prs?${params.toString()}`);
    items.push(...res.prs);
    cursor = res.next_cursor;
    if (cursor === null) {
      return { items, more: false };
    }
  }
  return { items, more: true };
}

export async function prExtras(repoId?: string): Promise<Map<string, PrExtra>> {
  const rows = await loadCube(prRepoQuery(repoId));
  const out = new Map<string, PrExtra>();
  for (const r of rows) {
    const id = r["PullRequests.pr_id"];
    const method = r["PullRequests.merge_method"];
    const band = r["PullRequests.ai_share_band"];
    if (typeof id === "string") {
      out.set(id, {
        merge_method: typeof method === "string" && method !== "" ? method : null,
        band: typeof band === "string" ? band : null,
      });
    }
  }
  return out;
}

/** The PR list with the merge method and AI band of each PR; a failed Cube lookup is reported, not swallowed. */
export async function listPrsWithExtras(filters: { state?: string; repo_id?: string }) {
  const [list, extras] = await Promise.all([
    listPrs(filters),
    prExtras(filters.repo_id).then(
      (map) => ({ map, failed: false }),
      () => ({ map: new Map<string, PrExtra>(), failed: true }),
    ),
  ]);
  return { ...list, extra: extras.map, extraFailed: extras.failed };
}

/** `/o/{slug}/repos`: each repository with M01, M03, the merged PR count and the last fetch (DSH-015). */
export function ReposList({ slug }: { slug: string }) {
  const [range, setRange] = useRange();
  const threshold = useThreshold();
  const key = `${slug}|${range.from}|${range.to}`;
  const repos = useLoad(async () => {
    const [list, shares, merged] = await Promise.all([
      apiGet<{ repos: RepoItem[] }>("/v1/repos"),
      loadCube(repoShareQuery({ from: range.from, to: range.to })),
      listPrs({ state: "merged" }),
    ]);
    const counts = new Map<string, number>();
    for (const pr of merged.items) {
      const at = pr.merged_at?.slice(0, 10) ?? "";
      if (at >= range.from && at <= range.to) {
        counts.set(pr.repo_id, (counts.get(pr.repo_id) ?? 0) + 1);
      }
    }
    const byRepo = new Map(
      shares.map((r) => [
        String(r["Commits.repo_id"]),
        { share: num(r, "Commits.ai_share_landed"), coverage: num(r, "Commits.coverage_commits") },
      ]),
    );
    return {
      more: merged.more,
      rows: list.repos.map((r) => ({
        repo: r,
        share: byRepo.get(r.id)?.share ?? null,
        coverage: byRepo.get(r.id)?.coverage ?? null,
        merged: counts.get(r.id) ?? 0,
      })),
    };
  }, key);
  return (
    <div className={styles.page}>
      <RangePicker range={range} onChange={setRange} />
      <Show state={repos}>
        {({ rows, more }) => (
          <>
            <DataTable
              caption="Repositories"
              filename="repositories.csv"
              rows={rows}
              rowKey={(r) => r.repo.id}
              columns={[
                {
                  header: "Repository",
                  value: (r) => r.repo.full_name,
                  render: (r) => <Link href={`/o/${slug}/repos/${r.repo.id}`}>{r.repo.full_name}</Link>,
                },
                {
                  header: "% AI (M01)",
                  value: (r) => r.share,
                  render: (r) =>
                    r.share === null ? "No data for this period" : formatValue(r.share, "percent"),
                },
                {
                  header: "Coverage (M03)",
                  value: (r) => r.coverage,
                  render: (r) => <CoverageBadge coverage={r.coverage} threshold={threshold} />,
                },
                { header: "PRs merged", value: (r) => r.merged },
                {
                  header: "Last fetched",
                  value: (r) => r.repo.last_fetched_at,
                  render: (r) =>
                    r.repo.last_fetched_at === null
                      ? "Never"
                      : new Date(r.repo.last_fetched_at).toLocaleString(),
                },
              ]}
            />
            {more ? (
              <p className={styles.note}>
                Only the newest {String(PAGE * MAX_PAGES)} pull requests were counted.
              </p>
            ) : null}
            <p className={styles.note}>
              <Link href={`/o/${slug}/prs`}>All pull requests</Link>
            </p>
          </>
        )}
      </Show>
    </div>
  );
}

/** `/o/{slug}/repos/{id}`: the overview sections for one repository, M27, and its pull requests (DSH-015, PRD-011). */
export function RepoPage({ slug, id }: { slug: string; id: string }) {
  const repo = useLoad(async () => {
    const { repos } = await apiGet<{ repos: RepoItem[] }>("/v1/repos?include_archived=true");
    return repos.find((r) => r.id === id) ?? null;
  }, id);
  const prs = useLoad(async () => {
    return listPrsWithExtras({ repo_id: id });
  }, id);
  return (
    <Show state={repo}>
      {(r) =>
        r === null ? (
          <p role="alert">Repository not found.</p>
        ) : (
          <div className={styles.page}>
            <h1>{r.full_name}</h1>
            <Suspense fallback={<p aria-busy="true">Loading…</p>}>
              <Overview slug={slug} mode="repo" repoId={r.id} repoUrl={r.url} />
            </Suspense>
            <Show state={prs}>
              {({ items, more, extra, extraFailed }) => (
                <>
                  <PrTable
                    slug={slug}
                    items={items}
                    extra={extra}
                    extraFailed={extraFailed}
                    caption="Pull requests"
                    filename={`${r.full_name.replaceAll("/", "-")}-prs.csv`}
                  />
                  {more ? <p className={styles.note}>Only the newest pull requests are listed.</p> : null}
                </>
              )}
            </Show>
          </div>
        )
      }
    </Show>
  );
}

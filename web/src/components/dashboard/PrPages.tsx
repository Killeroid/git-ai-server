"use client";

import { PersonAccessNotice } from "@/components/PersonAccessNotice";
import Link from "next/link";
import { useEffect, useState } from "react";
import { apiGet } from "@/lib/api";
import type { PrAttributionResponse, PrDetail, RepoItem } from "@/lib/metrics";
import { AttributionDiff } from "./AttributionDiff";
import { CostLabel } from "./CostLabel";
import { DataTable } from "./DataTable";
import { MetricTile, formatValue } from "./MetricTile";
import { PrTable } from "./PrTable";
import { listPrsWithExtras } from "./RepoPages";
import { Failure, Show, useLoad, useThreshold } from "./useDashboard";
import styles from "./dashboard.module.css";

const POLL_MS = 2000;
const POLL_LIMIT_MS = 60_000;

type Attribution =
  | { status: "computing" }
  | { status: "slow" }
  | { status: "ok"; data: PrAttributionResponse }
  | { status: "error"; error: unknown };

function isAttribution(v: PrAttributionResponse | { status: string }): v is PrAttributionResponse {
  return "files" in v;
}

const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(resolve, ms);
  });

/** Polls the attribution every 2 s while the api answers 202 (the render is queued), for at most 60 s. */
function useAttribution(id: string): Attribution {
  const [state, setState] = useState<Attribution>({ status: "computing" });
  useEffect(() => {
    let cancelled = false;
    const stopped = (): boolean => cancelled;
    const run = async (): Promise<void> => {
      for (let waited = 0; waited <= POLL_LIMIT_MS; waited += POLL_MS) {
        const res = await apiGet<PrAttributionResponse | { status: string }>(`/v1/prs/${id}/attribution`);
        if (stopped()) {
          return;
        }
        if (isAttribution(res)) {
          setState({ status: "ok", data: res });
          return;
        }
        await sleep(POLL_MS);
        if (stopped()) {
          return;
        }
      }
      setState({ status: "slow" });
    };
    setState({ status: "computing" });
    run().catch((error: unknown) => {
      if (!cancelled) {
        setState({ status: "error", error });
      }
    });
    return () => {
      cancelled = true;
    };
  }, [id]);
  return state;
}

/** `/o/{slug}/prs`: every pull request, sortable, filterable by state and repository, with CSV (DSH-029, DSH-031). */
export function PrList({ slug }: { slug: string }) {
  const [state, setState] = useState("");
  const [repo, setRepo] = useState("");
  const repos = useLoad(() => apiGet<{ repos: RepoItem[] }>("/v1/repos"), slug);
  const prs = useLoad(() => listPrsWithExtras({ state, repo_id: repo }), `${state}|${repo}`);
  const names = new Map(
    repos.status === "ok" ? repos.data.repos.map((r) => [r.id, r.full_name] as const) : [],
  );
  return (
    <div className={styles.page}>
      <h1>Pull requests</h1>
      <PersonAccessNotice />
      <div className={styles.controls}>
        <label>
          State
          <select
            value={state}
            onChange={(e) => {
              setState(e.target.value);
            }}
          >
            <option value="">All</option>
            <option value="open">Open</option>
            <option value="merged">Merged</option>
            <option value="closed">Closed</option>
          </select>
        </label>
        <label>
          Repository
          <select
            value={repo}
            onChange={(e) => {
              setRepo(e.target.value);
            }}
          >
            <option value="">All</option>
            {[...names].map(([id, name]) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </select>
        </label>
      </div>
      <Show state={prs}>
        {({ items, more, extra, extraFailed }) => (
          <>
            <PrTable
              slug={slug}
              items={items}
              extra={extra}
              extraFailed={extraFailed}
              repoNames={names}
              caption="Pull requests"
              filename="pull-requests.csv"
            />
            {more ? <p className={styles.note}>Only the newest pull requests are listed.</p> : null}
          </>
        )}
      </Show>
    </div>
  );
}

function funnelTiles(f: NonNullable<PrDetail["funnel"]>) {
  return (
    <div className={styles.tiles}>
      <MetricTile label="Peak AI lines" value={f.peak_ai_lines} format="number" metricId="M14" />
      <MetricTile label="Landed AI lines" value={f.landed_ai_lines} format="number" metricId="M14" />
      <MetricTile
        label="AI lines that left before landing"
        value={f.rejected_ai_lines}
        format="number"
        metricId="M14"
      />
    </div>
  );
}

function CostSection({
  cost,
  slug,
  openable,
}: {
  cost: PrAttributionResponse["cost"];
  slug: string;
  openable: ReadonlySet<string>;
}) {
  if (cost === null) {
    return <p className={styles.note}>Cost is not available for this pull request.</p>;
  }
  return (
    <>
      <div className={styles.tiles}>
        <MetricTile
          label={<CostLabel metricId="M35" />}
          value={cost.cost_usd}
          format="currency"
          currency="USD"
          metricId="M35"
        />
        <MetricTile label="Tokens" value={cost.tokens} format="number" metricId="M35" />
      </div>
      <DataTable
        caption="API-equivalent cost by session and model"
        filename="pr-cost.csv"
        rows={cost.sessions}
        rowKey={(s) => `${s.session_key}|${s.model}`}
        columns={[
          { header: "Agent", value: (s) => s.agent },
          { header: "Model", value: (s) => s.model },
          { header: "Tokens (M35)", value: (s) => s.tokens, render: (s) => formatValue(s.tokens, "number") },
          {
            header: "API-equivalent cost (M35)",
            value: (s) => s.cost_usd,
            render: (s) => formatValue(s.cost_usd, "currency"),
          },
          {
            header: "Transcript",
            value: () => null,
            render: (s) =>
              openable.has(s.session_key) ? (
                <Link href={`/o/${slug}/sessions/${encodeURIComponent(s.session_key)}`}>Open</Link>
              ) : null,
          },
        ]}
      />
    </>
  );
}

/** `/o/{slug}/prs/{id}`: header, funnel numbers, line attribution, and cost (DSH-020, DSH-030). No person names (PRV-013). */
export function PrPage({ slug, id }: { slug: string; id: string }) {
  const threshold = useThreshold();
  const pr = useLoad(() => apiGet<PrDetail>(`/v1/prs/${id}`), id);
  const attribution = useAttribution(id);
  return (
    <div className={styles.page}>
      <PersonAccessNotice />
      <Show state={pr}>
        {(p) => {
          const openable = new Set(
            p.sessions.flatMap((s) =>
              s.can_open_transcript && s.session_key !== null ? [s.session_key] : [],
            ),
          );
          return (
            <>
              <header>
                <h1>
                  #{p.number} {p.title}
                </h1>
                <p className={styles.note}>
                  {p.repo_full_name}, {p.state}
                  {p.merge_method === null ? "" : `, ${p.merge_method} merge`}
                </p>
              </header>
              <div className={styles.tiles}>
                <MetricTile
                  label="% AI (this pull request)"
                  value={p.ai_share_landed}
                  format="percent"
                  metricId="M01"
                  coverage={p.coverage}
                  threshold={threshold}
                />
              </div>
              {p.funnel === null ? null : funnelTiles(p.funnel)}
              <section className={styles.section} aria-label="Line attribution">
                <h2>Line attribution</h2>
                {attribution.status === "computing" ? <p aria-busy="true">Computing…</p> : null}
                {attribution.status === "slow" ? <p role="status">Still computing, refresh later.</p> : null}
                {attribution.status === "error" ? <Failure error={attribution.error} /> : null}
                {attribution.status === "ok" ? (
                  <AttributionDiff
                    files={attribution.data.files}
                    truncated={attribution.data.truncated === true}
                    transcriptKeys={openable}
                    slug={slug}
                  />
                ) : null}
              </section>
              <section className={styles.section} aria-label="Sessions">
                <h2>Sessions</h2>
                {p.sessions.length === 0 ? (
                  <p className={styles.note}>No agent sessions are linked to this pull request.</p>
                ) : (
                  <ul>
                    {p.sessions.map((s, i) => (
                      <li key={s.session_key ?? `hidden-${String(i)}`}>
                        {s.agent === null ? "Agent not shown" : s.agent === "" ? "Agent unknown" : s.agent}
                        {s.model === null || s.model === "" ? "" : `, ${s.model}`}
                        {s.can_open_transcript && s.session_key !== null ? (
                          <>
                            {" "}
                            <Link href={`/o/${slug}/sessions/${encodeURIComponent(s.session_key)}`}>
                              Transcript
                            </Link>
                          </>
                        ) : null}
                      </li>
                    ))}
                  </ul>
                )}
              </section>
              <section className={styles.section} aria-label="Cost">
                <h2>
                  <CostLabel metricId="M35" />
                </h2>
                {attribution.status === "ok" ? (
                  <CostSection cost={attribution.data.cost} slug={slug} openable={openable} />
                ) : (
                  <p className={styles.note}>The cost appears with the attribution.</p>
                )}
              </section>
            </>
          );
        }}
      </Show>
    </div>
  );
}

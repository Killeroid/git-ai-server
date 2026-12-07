"use client";

import Link from "next/link";
import { apiGet } from "@/lib/api";
import { loadCube, ownSessionsQuery, type MeResponse } from "@/lib/metrics";
import { useSession } from "@/lib/session";
import { CostLabel } from "./CostLabel";
import { DataTable } from "./DataTable";
import { MetricTile } from "./MetricTile";
import { Show, useLoad } from "./useDashboard";
import styles from "./dashboard.module.css";

type OwnSession = { key: string; agent: string; repo: string; start: string };

async function loadMe(personId: string): Promise<{ me: MeResponse; sessions: OwnSession[] }> {
  const [me, rows] = await Promise.all([apiGet<MeResponse>("/v1/me"), loadCube(ownSessionsQuery(personId))]);
  const text = (v: unknown): string => (typeof v === "string" ? v : "");
  return {
    me,
    sessions: rows.map((r) => ({
      key: text(r["public_v1_sessions.session_id"]),
      agent: text(r["public_v1_sessions.agent"]),
      repo: text(r["public_v1_sessions.repo_url"]),
      start: text(r["public_v1_sessions.session_start_time"]),
    })),
  };
}

/** `/o/{slug}/me`: the caller's own 30-day summary and recent sessions; the same in both per-person flag states (DSH-022). */
export function MePage({ slug }: { slug: string }) {
  const { session } = useSession();
  const personId = session?.person_id ?? "";
  const state = useLoad(() => loadMe(personId), personId);
  return (
    <div className={styles.page}>
      <h1>My data</h1>
      <Show state={state}>
        {({ me, sessions }) => {
          const s = me.summary;
          const threshold = me.display.low_coverage_threshold;
          // the api counts an empty period as 0; with nothing at all to show, say so instead of showing zeros
          const empty =
            s.landed_ai_lines_30d === 0 &&
            s.sessions_30d === 0 &&
            s.api_equivalent_cost_30d === 0 &&
            s.ai_share_landed_30d === null;
          return (
            <>
              <div className={styles.tiles}>
                <MetricTile
                  label="Landed AI lines (30 days)"
                  value={empty ? null : s.landed_ai_lines_30d}
                  format="number"
                  metricId="M02"
                />
                <MetricTile
                  label="% AI (landed, 30 days)"
                  value={s.ai_share_landed_30d}
                  format="percent"
                  metricId="M01"
                  coverage={s.coverage_30d}
                  threshold={threshold}
                />
                <MetricTile
                  label="Sessions (30 days)"
                  value={empty ? null : s.sessions_30d}
                  format="number"
                  testId="tile-sessions"
                />
                <MetricTile
                  label={<CostLabel metricId="M30" />}
                  value={empty ? null : s.api_equivalent_cost_30d}
                  format="currency"
                  currency="USD"
                  metricId="M30"
                  help="Last 30 days."
                />
              </div>
              <DataTable
                caption="Recent sessions"
                filename="my-sessions.csv"
                rows={sessions}
                rowKey={(r) => r.key}
                empty="No sessions yet"
                columns={[
                  {
                    header: "Started",
                    value: (r) => r.start,
                    render: (r) => (r.start === "" ? "" : new Date(r.start).toLocaleString()),
                  },
                  { header: "Agent", value: (r) => r.agent },
                  { header: "Repository", value: (r) => r.repo },
                  {
                    header: "Transcript",
                    value: () => null,
                    render: (r) => (
                      <Link href={`/o/${slug}/sessions/${encodeURIComponent(r.key)}`}>Open</Link>
                    ),
                  },
                ]}
              />
            </>
          );
        }}
      </Show>
    </div>
  );
}

"use client";

import { useEffect, useState } from "react";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Table } from "@/components/Table";
import { failure } from "@/components/admin/common";
import { apiGet } from "@/lib/api";
import styles from "../admin/admin.module.css";

// ORG-012: health per org (members, installations, repos, last ingest, queue depth, failed jobs) and for the deployment,
// with the lag of each ClickHouse fact table behind Postgres (T30 `synced_at`).
type OrgHealth = {
  org_id: string;
  slug: string;
  name: string;
  members: number;
  installations: number;
  repos: number;
  last_ingest_at: string | null;
  queue_depth: number;
  failed_jobs: number;
};
type Health = {
  orgs: OrgHealth[];
  deployment: {
    queue_depth: number;
    failed_jobs: number;
    facts_sync_lag_seconds: Record<string, number | null>;
  };
};

export function HealthPage() {
  const [health, setHealth] = useState<Health | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiGet<Health>("/v1/platform/health").then(setHealth, (e: unknown) => setError(failure(e)));
  }, []);

  return (
    <div>
      <h1>Platform health</h1>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {health === null ? (
        <p aria-busy="true">Loading…</p>
      ) : (
        <>
          <Table
            caption="Orgs"
            head={["Org", "Members", "Installations", "Repos", "Last ingest", "Queue depth", "Failed jobs"]}
          >
            {health.orgs.map((o) => (
              <tr key={o.org_id}>
                <td>{o.name}</td>
                <td>{o.members}</td>
                <td>{o.installations}</td>
                <td>{o.repos}</td>
                <td>{o.last_ingest_at ?? "never"}</td>
                <td>{o.queue_depth}</td>
                <td className={o.failed_jobs > 0 ? styles.bad : undefined}>{o.failed_jobs}</td>
              </tr>
            ))}
          </Table>
          <h2>Deployment</h2>
          <p>
            Queue depth {health.deployment.queue_depth}, failed jobs {health.deployment.failed_jobs}.
          </p>
          <Table caption="Fact table lag behind Postgres" head={["Table", "Lag (seconds)"]}>
            {Object.entries(health.deployment.facts_sync_lag_seconds).map(([table, lag]) => (
              <tr key={table}>
                <td className={styles.mono}>{table}</td>
                <td>{lag ?? "no data"}</td>
              </tr>
            ))}
          </Table>
        </>
      )}
    </div>
  );
}

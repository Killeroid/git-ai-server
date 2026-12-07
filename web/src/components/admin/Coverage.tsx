"use client";

import { useEffect, useState } from "react";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Table } from "@/components/Table";
import { apiGet } from "@/lib/api";
import type { CoverageRow } from "@/lib/types";
import styles from "./admin.module.css";
import { failure } from "./common";

// ADM-013, ADM-016: note coverage per org, team and repo, and the health of installed clients (T31).
type ClientRow = {
  key: string;
  label: string;
  installs: number;
  active_7d: number;
  stale: number;
  notes_stale: number;
  versions: { version: string; installs: number }[];
};
type ClientHealth = { group_by: "os" | "team" | "version"; rows: ClientRow[] };
type Scope = "org" | "team" | "repo";

const SCOPES: { scope: Scope; title: string }[] = [
  { scope: "org", title: "Organisation" },
  { scope: "team", title: "Teams" },
  { scope: "repo", title: "Repos" },
];

/** The coverage number as a badge; no landed commits at all is "No data", not 0%. */
function CoverageBadge({ row, threshold }: { row: CoverageRow; threshold: number }) {
  if (row.tracked + row.bot + row.untracked === 0) {
    return <span className={styles.badge}>No data</span>;
  }
  const low = row.coverage < threshold;
  return (
    <span className={low ? styles.warn : styles.ok}>
      {(row.coverage * 100).toFixed(1)}%{low ? " (low)" : ""}
    </span>
  );
}

function CoverageTable({
  scope,
  title,
  threshold,
  onError,
}: {
  scope: Scope;
  title: string;
  threshold: number;
  onError: (m: string) => void;
}) {
  const [rows, setRows] = useState<CoverageRow[] | null>(null);
  useEffect(() => {
    apiGet<CoverageRow[]>(`/v1/coverage?scope=${scope}`).then(setRows, (e: unknown) => onError(failure(e)));
  }, [scope, onError]);
  return (
    <section>
      <h2>{title}</h2>
      {scope === "team" ? (
        <p className={styles.muted}>
          A person who belongs to more than one team is counted in each of them, so team rows can add up to
          more than the organisation. A team smaller than the minimum team size is counted in its parent team.
        </p>
      ) : null}
      {rows === null ? (
        <p aria-busy="true">Loading…</p>
      ) : rows.length === 0 ? (
        <p>No data.</p>
      ) : (
        <Table
          caption={`Coverage by ${title.toLowerCase()}`}
          head={["Name", "Tracked", "Bot", "Untracked", "Pending", "Coverage"]}
        >
          {rows.map((r) => (
            <tr key={`${r.scope}:${r.id}`}>
              <td>{r.name}</td>
              <td>{r.tracked}</td>
              <td>{r.bot}</td>
              <td>{r.untracked}</td>
              <td>{r.pending}</td>
              <td>
                <CoverageBadge row={r} threshold={threshold} />
              </td>
            </tr>
          ))}
        </Table>
      )}
    </section>
  );
}

function Clients({
  groupBy,
  title,
  onError,
}: {
  groupBy: "os" | "version";
  title: string;
  onError: (m: string) => void;
}) {
  const [rows, setRows] = useState<ClientRow[] | null>(null);
  useEffect(() => {
    apiGet<ClientHealth>(`/v1/clients?group_by=${groupBy}`).then(
      (r) => setRows(r.rows),
      (e: unknown) => onError(failure(e)),
    );
  }, [groupBy, onError]);
  return (
    <section>
      <h2>{title}</h2>
      {rows === null ? (
        <p aria-busy="true">Loading…</p>
      ) : rows.length === 0 ? (
        <p>No installs yet.</p>
      ) : (
        <Table
          caption={title}
          head={[
            groupBy === "os" ? "Operating system" : "Version",
            "Installs",
            "Active in 7 days",
            "Stale",
            "Notes stale",
          ]}
        >
          {rows.map((r) => (
            <tr key={r.key}>
              <td>{r.label}</td>
              <td>{r.installs}</td>
              <td>{r.active_7d}</td>
              <td>{r.stale}</td>
              <td>{r.notes_stale}</td>
            </tr>
          ))}
        </Table>
      )}
    </section>
  );
}

export function Coverage() {
  const [error, setError] = useState<string | null>(null);
  const [threshold, setThreshold] = useState(0.8);

  useEffect(() => {
    apiGet<{ value: unknown }>("/v1/admin/settings/low_coverage_threshold").then(
      (r) => {
        if (typeof r.value === "number") {
          setThreshold(r.value);
        }
      },
      (e: unknown) => setError(failure(e)),
    );
  }, []);

  return (
    <div>
      <h1>Coverage and clients</h1>
      <p>
        Coverage is the share of landed commits that carry a note or come from a known AI agent. Commits with
        no landed history yet show as No data. Automation and merge commits are left out.
      </p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {SCOPES.map((s) => (
        <CoverageTable
          key={s.scope}
          scope={s.scope}
          title={s.title}
          threshold={threshold}
          onError={setError}
        />
      ))}
      <Clients groupBy="os" title="Clients by operating system" onError={setError} />
      <Clients groupBy="version" title="Clients by version" onError={setError} />
    </div>
  );
}

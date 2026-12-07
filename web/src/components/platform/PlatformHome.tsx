"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Table } from "@/components/Table";
import { failure } from "@/components/admin/common";
import { apiGet } from "@/lib/api";
import { hasPlatformRole, useSession } from "@/lib/session";
import styles from "../admin/admin.module.css";

// ORG-012: the platform landing page. Every platform role sees the links of the pages its role may open; superusers and
// analysts with data access also see M01, M03 and M31 per org (07) with the operational counts labelled as such.
type Entry = {
  org_id: string;
  slug: string;
  name: string;
  m01_pct_ai: number | null;
  m03_coverage: number | null;
  m31_seat_cost_usd: number | null;
  members: number;
  repos: number;
  last_ingest_at: string | null;
};

const pct = (v: number | null): string => (v === null ? "no data" : `${(v * 100).toFixed(1)}%`);
const usd = (v: number | null): string => (v === null ? "no data" : `$${v.toFixed(2)}`);

export function PlatformHome() {
  const { session } = useSession();
  const canSeeData =
    session !== null && session.platform_data_access && hasPlatformRole(session, ["superuser", "analyst"]);
  const setup = session !== null && hasPlatformRole(session, ["superuser", "operator"]);
  const superuser = session !== null && hasPlatformRole(session, ["superuser"]);
  const [orgs, setOrgs] = useState<Entry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!canSeeData) {
      return;
    }
    apiGet<{ orgs: Entry[] }>("/v1/platform/overview").then(
      (r) => setOrgs(r.orgs),
      (e: unknown) => setError(failure(e)),
    );
  }, [canSeeData]);

  return (
    <div>
      <h1>Platform</h1>
      <ul className={styles.list}>
        {setup ? (
          <>
            <li>
              <Link href="/platform/orgs">Orgs and installations</Link>
            </li>
            <li>
              <Link href="/platform/settings">Deployment settings</Link>
            </li>
            <li>
              <Link href="/platform/providers">Sign-in providers</Link>
            </li>
            <li>
              <Link href="/platform/domains">Email domain claims</Link>
            </li>
          </>
        ) : null}
        {superuser ? (
          <>
            <li>
              <Link href="/platform/roles">Platform roles</Link>
            </li>
            <li>
              <Link href="/platform/erasure">Erasure</Link>
            </li>
          </>
        ) : null}
        <li>
          <Link href="/platform/health">Health</Link>
        </li>
      </ul>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {canSeeData ? (
        orgs === null ? (
          <p aria-busy="true">Loading…</p>
        ) : (
          <>
            <Table
              caption="Orgs, last 30 days"
              head={[
                "Org",
                "AI share of landed lines (M01)",
                "Coverage (M03)",
                "Seat cost (M31)",
                "Members (count)",
                "Repos (count)",
                "Last ingest (operational)",
              ]}
            >
              {orgs.map((o) => (
                <tr key={o.org_id}>
                  <td>
                    <Link href={`/o/${o.slug}/`}>{o.name}</Link>
                  </td>
                  <td>{pct(o.m01_pct_ai)}</td>
                  <td>{pct(o.m03_coverage)}</td>
                  <td>{usd(o.m31_seat_cost_usd)}</td>
                  <td>{o.members}</td>
                  <td>{o.repos}</td>
                  <td>{o.last_ingest_at ?? "never"}</td>
                </tr>
              ))}
            </Table>
            <p className={styles.muted}>
              Members, repos and last ingest are operational counts, not metrics. A metric without data shows
              &quot;no data&quot;, never zero.
            </p>
          </>
        )
      ) : (
        <p className={styles.muted}>
          Your role does not include org data. Setup pages and health are open to you.
        </p>
      )}
    </div>
  );
}

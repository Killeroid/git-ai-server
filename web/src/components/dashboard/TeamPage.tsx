"use client";

import { useRouter, useSearchParams } from "next/navigation";
import { Suspense, useEffect } from "react";
import { apiGet } from "@/lib/api";
import type { TeamItem } from "@/lib/metrics";
import { Overview } from "./Overview";
import { Show, useLoad } from "./useDashboard";
import styles from "./dashboard.module.css";

const REPORTED = "Teams under the minimum size are shown as part of their parent team.";

/**
 * `/o/{slug}/teams/{id}`: the overview sections for a team and its sub-teams (DSH-014). A team under the minimum size is
 * sent to the team it is reported under, with a note (PRV-009).
 */
export function TeamPage({ slug, id }: { slug: string; id: string }) {
  const router = useRouter();
  const params = useSearchParams();
  const teams = useLoad(() => apiGet<{ teams: TeamItem[] }>("/v1/teams"), id);
  const team = teams.status === "ok" ? (teams.data.teams.find((t) => t.id === id) ?? null) : null;
  const target = team?.reported_as_parent === true ? team.effective_team_id : null;
  useEffect(() => {
    if (target !== null) {
      router.replace(`/o/${slug}/teams/${target}?note=reported`);
    }
  }, [target, router, slug]);
  return (
    <Show state={teams}>
      {() =>
        team === null ? (
          <p role="alert">Team not found.</p>
        ) : target !== null ? (
          <p aria-busy="true">Taking you to the team this one is reported under…</p>
        ) : (
          <div className={styles.page}>
            <h1>{team.name}</h1>
            <Suspense fallback={<p aria-busy="true">Loading…</p>}>
              <Overview
                slug={slug}
                mode="team"
                teamId={team.id}
                before={params.get("note") === "reported" ? <p role="status">{REPORTED}</p> : null}
              />
            </Suspense>
          </div>
        )
      }
    </Show>
  );
}

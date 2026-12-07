"use client";

import { useRouter } from "next/navigation";
import { apiGet, type RequestOptions } from "@/lib/api";
import type { TeamItem } from "@/lib/metrics";
import { Show, useLoad } from "./useDashboard";
import styles from "./dashboard.module.css";

/** Teams that reach the minimum size, each followed by the small teams reported as part of it (those are disabled, D47). */
export function orderTeams(teams: TeamItem[]): { team: TeamItem; child: boolean }[] {
  const top = teams.filter((t) => !t.reported_as_parent);
  return top.flatMap((t) => [
    { team: t, child: false },
    ...teams
      .filter((c) => c.reported_as_parent && c.effective_team_id === t.id)
      .map((c) => ({ team: c, child: true })),
  ]);
}

const noOptions: RequestOptions | undefined = undefined;

export function TeamPicker({ slug, current }: { slug: string; current?: string }) {
  const router = useRouter();
  const state = useLoad(() => apiGet<{ teams: TeamItem[] }>("/v1/teams", noOptions), slug);
  return (
    <Show state={state}>
      {({ teams }) =>
        teams.length === 0 ? null : (
          <div className={styles.controls}>
            <label>
              Team
              <select
                value={current ?? ""}
                onChange={(e) => {
                  router.push(e.target.value === "" ? `/o/${slug}` : `/o/${slug}/teams/${e.target.value}`);
                }}
              >
                <option value="">Whole organisation</option>
                {orderTeams(teams).map(({ team, child }) => (
                  <option key={team.id} value={team.id} disabled={child}>
                    {child ? `- ${team.name} (reported under its parent)` : team.name}
                  </option>
                ))}
              </select>
            </label>
          </div>
        )
      }
    </Show>
  );
}

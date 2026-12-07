"use client";

import { useEffect, useState } from "react";
import { apiGet } from "@/lib/api";
import { loadCube, num, peopleQuery, type Scope } from "@/lib/metrics";
import { isOrgAdmin, useSession } from "@/lib/session";
import styles from "./dashboard.module.css";

export type PersonOption = { id: string; label: string };

type ViewProps = { allowed: boolean; people: PersonOption[]; value: string; onChange: (id: string) => void };

/** Renders nothing unless the caller may see people (PRV-008): no disabled control and no hint for everyone else. */
export function PersonFilterView({ allowed, people, value, onChange }: ViewProps) {
  if (!allowed) {
    return null;
  }
  return (
    <label data-testid="person-filter">
      Person
      <select value={value} onChange={(e) => onChange(e.target.value)}>
        <option value="">Everyone</option>
        {people.map((p) => (
          <option key={p.id} value={p.id}>
            {p.label}
          </option>
        ))}
      </select>
    </label>
  );
}

type Named = { items: { person_id: string; display_name: string }[] };

/**
 * `session.org.can_view_people` is the only switch (org admins and platform superusers and analysts in both flag states,
 * managers only with the flag on). The options are the people with landed commits in the scope, as far as the api lets
 * the caller see them; an org admin gets their names from the people search, anyone else sees a short id.
 */
export function PersonFilter({
  scope,
  value,
  onChange,
}: {
  scope: Omit<Scope, "personId">;
  value: string;
  onChange: (id: string) => void;
}) {
  const { session } = useSession();
  const allowed = session?.org?.can_view_people === true;
  const admin = session !== null && isOrgAdmin(session);
  const [people, setPeople] = useState<PersonOption[]>([]);
  const key = JSON.stringify(scope);

  useEffect(() => {
    if (!allowed) {
      return;
    }
    let cancelled = false;
    const run = async (): Promise<PersonOption[]> => {
      const rows = await loadCube(peopleQuery(scope));
      const names = new Map<string, string>();
      if (admin) {
        try {
          const found = await apiGet<Named>("/v1/admin/people?q=");
          found.items.forEach((p) => names.set(p.person_id, p.display_name));
        } catch {
          // names are optional: the ids are shown
        }
      }
      return rows.flatMap((r) => {
        const id = r["Commits.author_person_id"];
        return typeof id === "string" && id !== "" && num(r, "Commits.landed_ai_lines") !== null
          ? [{ id, label: names.get(id) ?? `Person ${id.slice(0, 8)}` }]
          : [];
      });
    };
    run().then(
      (next) => {
        if (!cancelled) {
          setPeople(next);
        }
      },
      () => {
        if (!cancelled) {
          setPeople([]);
        }
      },
    );
    return () => {
      cancelled = true;
    };
  }, [allowed, admin, key]);

  if (!allowed) {
    return null;
  }
  return (
    <div className={styles.controls}>
      <PersonFilterView allowed people={people} value={value} onChange={onChange} />
    </div>
  );
}

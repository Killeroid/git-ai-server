"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Table } from "@/components/Table";
import { apiGet, apiSend } from "@/lib/api";
import styles from "./admin.module.css";
import { failure, PersonSearch, useOnce, type Person } from "./common";

// ADM-014, IDN-040, IDN-041: team parents (D47), team managers and person roles.
type Team = {
  id: string;
  name: string;
  parent_team_id: string | null;
  member_count: number;
  source: "entra" | "manual";
};
type TeamItem = {
  team_id: string;
  name: string;
  parent_team_id: string | null;
  parent_source: "entra" | "admin";
  source: "entra" | "manual";
  member_count: number;
};
type Manager = { person_id: string; display_name: string; source: "entra" | "manual" };
type Role = "member" | "manager" | "admin";

const ROLES: Role[] = ["member", "manager", "admin"];
const toRole = (v: string): Role => (v === "admin" ? "admin" : v === "manager" ? "manager" : "member");

/** Teams in tree order (a parent before its children), with their depth. A cycle or a missing parent ends at the root. */
function inTreeOrder(teams: Team[]): { team: Team; depth: number }[] {
  const ids = new Set(teams.map((t) => t.id));
  const children = new Map<string | null, Team[]>();
  for (const t of teams) {
    const key = t.parent_team_id !== null && ids.has(t.parent_team_id) ? t.parent_team_id : null;
    children.set(key, [...(children.get(key) ?? []), t]);
  }
  const out: { team: Team; depth: number }[] = [];
  const seen = new Set<string>();
  const walk = (key: string | null, depth: number) => {
    for (const t of (children.get(key) ?? []).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!seen.has(t.id)) {
        seen.add(t.id);
        out.push({ team: t, depth });
        walk(t.id, depth + 1);
      }
    }
  };
  walk(null, 0);
  return out;
}

function Managers({ team, onError }: { team: Team; onError: (m: string) => void }) {
  const [items, setItems] = useState<Manager[] | null>(null);
  const [person, setPerson] = useState<Person | null>(null);
  const once = useOnce();
  const base = `/v1/admin/teams/${team.id}/managers`;

  const load = useCallback(async () => {
    try {
      setItems((await apiGet<{ items: Manager[] }>(base)).items);
    } catch (e) {
      onError(failure(e));
    }
  }, [base, onError]);

  useEffect(() => {
    void load();
  }, [load]);

  const add = () => {
    if (person === null) {
      return;
    }
    once.run(async () => {
      try {
        await apiSend("POST", base, { person_id: person.person_id });
        setPerson(null);
        await load();
      } catch (e) {
        onError(failure(e));
      }
    });
  };

  const remove = (m: Manager) => {
    once.run(async () => {
      try {
        await apiSend("DELETE", `${base}/${m.person_id}`);
        await load();
      } catch (e) {
        onError(failure(e));
      }
    });
  };

  return (
    <div>
      <h3>Managers of {team.name}</h3>
      {items === null ? (
        <p aria-busy="true">Loading…</p>
      ) : items.length === 0 ? (
        <p>No managers.</p>
      ) : (
        <ul className={styles.list}>
          {items.map((m) => (
            <li key={m.person_id}>
              {m.display_name}{" "}
              <span className={styles.badge}>{m.source === "entra" ? "from Entra" : "added here"}</span>
              {m.source === "manual" ? (
                <Button variant="secondary" disabled={once.busy} onClick={() => remove(m)}>
                  Remove {m.display_name}
                </Button>
              ) : (
                <span className={styles.muted}>Change it in Entra</span>
              )}
            </li>
          ))}
        </ul>
      )}
      <PersonSearch label="Add a manager" picked={person} onPick={setPerson} onError={onError} />
      <Button disabled={person === null || once.busy} onClick={add}>
        Add manager
      </Button>
    </div>
  );
}

function Roles({ onError, onNotice }: { onError: (m: string) => void; onNotice: (m: string) => void }) {
  const { slug } = useParams<{ slug: string }>();
  const [person, setPerson] = useState<Person | null>(null);
  const [role, setRole] = useState<Role>("member");
  const once = useOnce();

  const send = (value: Role | null) => {
    if (person === null) {
      return;
    }
    once.run(async () => {
      try {
        const r = await apiSend<{ role: Role; role_source: string }>(
          "PUT",
          `/v1/admin/people/${person.person_id}/role`,
          {
            role: value,
          },
        );
        onNotice(
          value === null
            ? `${person.display_name}'s manual role is cleared; the next directory sync applies the Entra role.`
            : `${person.display_name} is now ${r.role} (set by hand).`,
        );
      } catch (e) {
        onError(failure(e));
      }
    });
  };

  return (
    <section>
      <h2>Person roles</h2>
      <p>
        A role set here is kept when the directory syncs. Clearing it hands the role back to Entra. To invite
        people or remove a membership, use the <Link href={`/o/${slug}/admin/members`}>Members page</Link>.
      </p>
      <PersonSearch picked={person} onPick={setPerson} onError={onError} />
      <div className={styles.actions}>
        <label htmlFor="person-role">Role</label>
        <select
          id="person-role"
          className={styles.select}
          value={role}
          onChange={(e) => setRole(toRole(e.target.value))}
        >
          {ROLES.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
        <Button disabled={person === null || once.busy} onClick={() => send(role)}>
          Set role
        </Button>
        <Button variant="secondary" disabled={person === null || once.busy} onClick={() => send(null)}>
          Clear manual role
        </Button>
      </div>
    </section>
  );
}

export function Teams() {
  const { slug } = useParams<{ slug: string }>();
  const [teams, setTeams] = useState<Team[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [managing, setManaging] = useState<Team | null>(null);
  const once = useOnce();

  const load = useCallback(async () => {
    try {
      const r = await apiGet<{ items: TeamItem[] }>("/v1/admin/teams");
      setTeams(
        r.items.map((t) => ({
          id: t.team_id,
          name: t.name,
          parent_team_id: t.parent_team_id,
          member_count: t.member_count,
          source: t.source,
        })),
      );
    } catch (e) {
      setError(failure(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const setParent = (team: Team, parent: string | null) => {
    setError(null);
    setNotice(null);
    once.run(async () => {
      try {
        await apiSend("PUT", `/v1/admin/teams/${team.id}/parent`, { parent_team_id: parent });
        setNotice(parent === null ? `${team.name} has no parent now.` : `Parent of ${team.name} saved.`);
        await load();
      } catch (e) {
        setError(failure(e));
      }
    });
  };

  const rows = teams === null ? [] : inTreeOrder(teams);

  return (
    <div>
      <h1>Teams and roles</h1>
      <p>
        Every team of this organisation. Entra teams get their name and members from Entra; a parent set here
        is kept when the directory syncs. Create or edit manual teams and their members on the{" "}
        <Link href={`/o/${slug}/admin/members`}>Members page</Link>.
      </p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {notice === null ? null : <p role="status">{notice}</p>}
      {teams === null ? (
        <p aria-busy="true">Loading…</p>
      ) : teams.length === 0 ? (
        <p>No teams yet.</p>
      ) : (
        <Table caption="Teams" head={["Team", "Source", "Members", "Parent", "", ""]}>
          {rows.map(({ team, depth }) => (
            <tr key={team.id}>
              <td style={{ paddingInlineStart: `${String(10 + depth * 20)}px` }}>{team.name}</td>
              <td>{team.source === "entra" ? "Entra" : "Manual"}</td>
              <td>{team.member_count}</td>
              <td>
                <select
                  aria-label={`Parent of ${team.name}`}
                  className={styles.select}
                  value={team.parent_team_id ?? ""}
                  disabled={once.busy}
                  onChange={(e) => setParent(team, e.target.value === "" ? null : e.target.value)}
                >
                  <option value="">No parent</option>
                  {teams
                    .filter((t) => t.id !== team.id)
                    .map((t) => (
                      <option key={t.id} value={t.id}>
                        {t.name}
                      </option>
                    ))}
                </select>
              </td>
              <td>
                <Button
                  variant="secondary"
                  disabled={once.busy || team.parent_team_id === null}
                  onClick={() => setParent(team, null)}
                >
                  Clear parent of {team.name}
                </Button>
              </td>
              <td>
                <Button variant="secondary" onClick={() => setManaging(team)}>
                  Managers of {team.name}
                </Button>
              </td>
            </tr>
          ))}
        </Table>
      )}
      {managing === null ? null : <Managers key={managing.id} team={managing} onError={setError} />}
      <Roles onError={setError} onNotice={setNotice} />
    </div>
  );
}

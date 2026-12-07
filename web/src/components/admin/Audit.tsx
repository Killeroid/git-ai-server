"use client";

import { useCallback, useEffect, useState, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { Table } from "@/components/Table";
import { apiGet } from "@/lib/api";
import styles from "./admin.module.css";
import { failure, PersonSearch, type Person } from "./common";

// ADM-012, PLT-020: the audit log of the request org, newest first, filterable and paged by cursor.
type Entry = {
  at: string;
  actor_person_id: string | null;
  actor_name: string | null;
  action: string;
  target: string;
  details: unknown;
};
type Page = { items: Entry[]; next_cursor: string | null };
type Filters = { action: string; from: string; to: string; actor: Person | null };

const PAGE = 50;
const EMPTY: Filters = { action: "", from: "", to: "", actor: null };

/** The query string of a filter set; `datetime-local` text is read as local time and sent as UTC. */
function queryOf(f: Filters, cursor: string | null): string {
  const q = new URLSearchParams({ limit: String(PAGE) });
  if (f.action.trim() !== "") {
    q.set("action", f.action.trim());
  }
  if (f.from !== "") {
    q.set("from", new Date(f.from).toISOString());
  }
  if (f.to !== "") {
    q.set("to", new Date(f.to).toISOString());
  }
  if (f.actor !== null) {
    q.set("actor", f.actor.person_id);
  }
  if (cursor !== null) {
    q.set("cursor", cursor);
  }
  return q.toString();
}

export function Audit() {
  const [draft, setDraft] = useState<Filters>(EMPTY);
  const [applied, setApplied] = useState<Filters>(EMPTY);
  const [items, setItems] = useState<Entry[] | null>(null);
  const [next, setNext] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async (filters: Filters, cursor: string | null) => {
    try {
      const page = await apiGet<Page>(`/v1/admin/audit-log?${queryOf(filters, cursor)}`);
      setItems((old) => (cursor === null || old === null ? page.items : [...old, ...page.items]));
      setNext(page.next_cursor);
    } catch (e) {
      setError(failure(e));
    }
  }, []);

  useEffect(() => {
    void load(EMPTY, null);
  }, [load]);

  const apply = (e: SyntheticEvent) => {
    e.preventDefault();
    setError(null);
    setApplied(draft);
    void load(draft, null);
  };

  return (
    <div>
      <h1>Audit log</h1>
      <p>Every change an administrator makes, newest first. Details never contain secrets or prompt text.</p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      <form onSubmit={apply} className={styles.form} aria-label="Filter the audit log">
        <Field
          label="Action"
          hint="For example settings.min_team_size"
          value={draft.action}
          onChange={(e) => setDraft({ ...draft, action: e.target.value })}
          autoComplete="off"
        />
        <Field
          label="From"
          type="datetime-local"
          value={draft.from}
          onChange={(e) => setDraft({ ...draft, from: e.target.value })}
        />
        <Field
          label="To"
          type="datetime-local"
          value={draft.to}
          onChange={(e) => setDraft({ ...draft, to: e.target.value })}
        />
        <PersonSearch
          label="Actor"
          picked={draft.actor}
          onPick={(p) => setDraft({ ...draft, actor: p })}
          onError={setError}
        />
        <div className={styles.actions}>
          <Button type="submit">Apply filters</Button>
          <Button
            variant="secondary"
            onClick={() => {
              setDraft(EMPTY);
              setApplied(EMPTY);
              setError(null);
              void load(EMPTY, null);
            }}
          >
            Clear filters
          </Button>
        </div>
      </form>
      {items === null ? (
        <p aria-busy="true">Loading…</p>
      ) : items.length === 0 ? (
        <p>No entries match.</p>
      ) : (
        <Table caption="Audit log" head={["When (UTC)", "Who", "Action", "Target", "Details"]}>
          {items.map((i) => (
            <tr key={`${i.at}-${i.action}-${i.target}`}>
              <td>{i.at.replace("T", " ").slice(0, 19)}</td>
              <td>{i.actor_name ?? i.actor_person_id ?? "System or API key"}</td>
              <td className={styles.mono}>{i.action}</td>
              <td className={styles.mono}>{i.target}</td>
              <td className={styles.mono}>{JSON.stringify(i.details)}</td>
            </tr>
          ))}
        </Table>
      )}
      {next === null ? null : (
        <p>
          <Button variant="secondary" onClick={() => void load(applied, next)}>
            Load more
          </Button>
        </p>
      )}
    </div>
  );
}

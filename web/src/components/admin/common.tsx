"use client";

import { useRef, useState, type ReactNode } from "react";
import { Button } from "@/components/Button";
import { Field } from "@/components/Field";
import { ApiError, apiGet } from "@/lib/api";
import styles from "./admin.module.css";

export type Person = { person_id: string; display_name: string; email: string };

export const failure = (e: unknown): string =>
  e instanceof ApiError ? e.message : "Something went wrong. Reload the page and try again.";

/** One request at a time: a double click must not send two. */
export function useOnce(): { busy: boolean; run: (job: () => Promise<void>) => void } {
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  return {
    busy,
    run: (job) => {
      if (inFlight.current) {
        return;
      }
      inFlight.current = true;
      setBusy(true);
      void job().finally(() => {
        inFlight.current = false;
        setBusy(false);
      });
    },
  };
}

/** An in-page confirmation (never `window.confirm`): a labelled region with the question and its buttons. */
export function Dialog({ title, children }: { title: string; children: ReactNode }) {
  return (
    <div role="dialog" aria-modal="false" aria-label={title} className={styles.dialog}>
      <strong>{title}</strong>
      {children}
    </div>
  );
}

/** Searches `GET /v1/admin/people?q=` and reports the chosen person. */
export function PersonSearch({
  label = "Find a person",
  picked,
  onPick,
  onError,
}: {
  label?: string;
  picked: Person | null;
  onPick: (p: Person | null) => void;
  onError: (message: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Person[] | null>(null);

  const search = () => {
    apiGet<{ items: Person[] }>(`/v1/admin/people?q=${encodeURIComponent(query.trim())}`).then(
      (r) => setResults(r.items),
      (err: unknown) => onError(failure(err)),
    );
  };

  return (
    <div>
      <div
        className={styles.actions}
        role="search"
        onKeyDown={(e) => {
          if (e.key === "Enter") {
            e.preventDefault();
            search();
          }
        }}
      >
        <Field label={label} value={query} onChange={(e) => setQuery(e.target.value)} autoComplete="off" />
        <Button variant="secondary" onClick={search}>
          Search
        </Button>
      </div>
      {results === null ? null : results.length === 0 ? (
        <p className={styles.muted}>Nobody matches.</p>
      ) : (
        <ul className={styles.list}>
          {results.map((p) => (
            <li key={p.person_id}>
              <Button variant="secondary" onClick={() => onPick(p)}>
                {p.display_name} ({p.email})
              </Button>
            </li>
          ))}
        </ul>
      )}
      {picked === null ? null : (
        <p role="status">
          Selected: <strong>{picked.display_name}</strong> ({picked.email}){" "}
          <Button variant="secondary" onClick={() => onPick(null)}>
            Clear selection
          </Button>
        </p>
      )}
    </div>
  );
}

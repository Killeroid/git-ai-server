"use client";

import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { Table } from "@/components/Table";
import { ApiError, apiGet, apiSend } from "@/lib/api";
import styles from "./erasure.module.css";

// The wire shapes of docs/tasks/T41-retention-erasure.md ("Interfaces you provide"), 09 section 10 F1 and G31.
type Pending = { person_id: string; display_name: string; deactivated_at: string; due_at: string | null };
type Person = { person_id: string; display_name: string; email: string };
type Mode = "leaver" | "erasure";
type RequestItem = {
  id: string;
  person_id: string;
  mode: Mode;
  status: "queued" | "awaiting_platform" | "running" | "done" | "failed";
  trigger: "admin" | "auto";
  created_at: string;
  completed_at: string | null;
  report: unknown;
};

const failure = (e: unknown): string =>
  e instanceof ApiError ? e.message : "Something went wrong. Reload the page and try again.";

const day = (iso: string): string => iso.slice(0, 10);

/** One request at a time: a double click must not create two erasure requests. */
function useOnce(): { busy: boolean; run: (job: () => Promise<void>) => void } {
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

function PendingLeavers({
  items,
  onDone,
  onError,
}: {
  items: Pending[];
  onDone: () => void;
  onError: (m: string) => void;
}) {
  const [confirming, setConfirming] = useState<string | null>(null);
  const once = useOnce();

  const runNow = (person_id: string) => {
    once.run(async () => {
      try {
        await apiSend("POST", "/v1/admin/erasure", { person_id, mode: "leaver" });
        setConfirming(null);
        onDone();
      } catch (e) {
        onError(failure(e));
      }
    });
  };

  return (
    <section>
      <h2>Waiting for leaver processing</h2>
      <p>
        People who were deactivated. Their credentials are revoked automatically when the leaver processing
        period has passed; run it now to revoke them at once.
      </p>
      {items.length === 0 ? (
        <p>Nobody is waiting.</p>
      ) : (
        <Table caption="People waiting for leaver processing" head={["Name", "Deactivated", "Due", ""]}>
          {items.map((p) => (
            <tr key={p.person_id}>
              <td>{p.display_name}</td>
              <td>{day(p.deactivated_at)}</td>
              <td>{p.due_at === null ? "Never" : day(p.due_at)}</td>
              <td>
                {confirming === p.person_id ? (
                  <span className={styles.actions}>
                    <span>Revoke the credentials of {p.display_name}?</span>
                    <Button variant="danger" disabled={once.busy} onClick={() => runNow(p.person_id)}>
                      Confirm
                    </Button>
                    <Button variant="secondary" onClick={() => setConfirming(null)}>
                      Cancel
                    </Button>
                  </span>
                ) : (
                  <Button variant="secondary" onClick={() => setConfirming(p.person_id)}>
                    Run now
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </section>
  );
}

function NewRequest({ onDone, onError }: { onDone: () => void; onError: (m: string) => void }) {
  const [query, setQuery] = useState("");
  const [results, setResults] = useState<Person[]>([]);
  const [person, setPerson] = useState<Person | null>(null);
  const [mode, setMode] = useState<Mode>("leaver");
  const [everywhere, setEverywhere] = useState(false);
  const [typed, setTyped] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const once = useOnce();

  const search = (e: SyntheticEvent) => {
    e.preventDefault();
    const q = query.trim();
    if (q === "") {
      return;
    }
    void apiGet<{ items: Person[] }>(`/v1/admin/people?q=${encodeURIComponent(q)}`).then(
      (r) => setResults(r.items),
      (err: unknown) => onError(failure(err)),
    );
  };

  const confirmed = person !== null && typed.trim().toLowerCase() === person.email.toLowerCase();

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    if (person === null || !confirmed) {
      return;
    }
    once.run(async () => {
      try {
        const scope = mode === "erasure" && everywhere ? "all" : "org";
        const r = await apiSend<{ id: string; status: string }>("POST", "/v1/admin/erasure", {
          person_id: person.person_id,
          mode,
          scope,
        });
        setNotice(
          r.status === "awaiting_platform"
            ? "The request waits for a platform administrator to approve it."
            : "The request is queued.",
        );
        setPerson(null);
        setTyped("");
        setResults([]);
        setQuery("");
        onDone();
      } catch (err) {
        onError(failure(err));
      }
    });
  };

  return (
    <section>
      <h2>New request</h2>
      <form onSubmit={search} role="search">
        <Field label="Find a person" value={query} onChange={(e) => setQuery(e.target.value)} />
        <Button type="submit" variant="secondary">
          Search
        </Button>
      </form>
      {results.length > 0 && person === null ? (
        <ul aria-label="People found">
          {results.map((r) => (
            <li key={r.person_id}>
              <Button
                variant="secondary"
                onClick={() => {
                  setPerson(r);
                  setTyped("");
                  setNotice(null);
                }}
              >
                {r.display_name} ({r.email})
              </Button>
            </li>
          ))}
        </ul>
      ) : null}
      {notice === null ? null : <p role="status">{notice}</p>}
      {person === null ? null : (
        <form onSubmit={submit}>
          <p>
            Selected: <strong>{person.display_name}</strong> ({person.email})
          </p>
          <fieldset className={styles.modes}>
            <legend>What to do</legend>
            <label>
              <input
                type="radio"
                name="mode"
                checked={mode === "leaver"}
                onChange={() => setMode("leaver")}
              />{" "}
              Leaver: revoke credentials only
            </label>
            <label>
              <input
                type="radio"
                name="mode"
                checked={mode === "erasure"}
                onChange={() => setMode("erasure")}
              />{" "}
              Erasure: delete or pseudonymise this person&apos;s data
            </label>
          </fieldset>
          {mode === "erasure" ? (
            <label className={styles.toggle}>
              <input type="checkbox" checked={everywhere} onChange={(e) => setEverywhere(e.target.checked)} />
              Erase in every org (a platform administrator must approve)
            </label>
          ) : null}
          <Field
            label={`Type ${person.email} to confirm`}
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
          />
          <Button type="submit" variant="danger" disabled={!confirmed || once.busy}>
            {mode === "erasure" ? "Erase this person" : "Revoke credentials"}
          </Button>
        </form>
      )}
    </section>
  );
}

function Requests({ items }: { items: RequestItem[] }) {
  const [open, setOpen] = useState<string | null>(null);
  const shown = items.find((r) => r.id === open);
  return (
    <section>
      <h2>Requests</h2>
      {items.length === 0 ? (
        <p>No requests yet.</p>
      ) : (
        <Table
          caption="Erasure requests"
          head={["Person", "Mode", "Status", "Started by", "Requested", "Done", ""]}
        >
          {items.map((r) => (
            <tr key={r.id}>
              <td>{r.person_id.slice(0, 8)}</td>
              <td>{r.mode}</td>
              <td>{r.status}</td>
              <td>{r.trigger === "auto" ? "Automatic" : "Admin"}</td>
              <td>{day(r.created_at)}</td>
              <td>{r.completed_at === null ? "" : day(r.completed_at)}</td>
              <td>
                <Button variant="secondary" onClick={() => setOpen(open === r.id ? null : r.id)}>
                  {open === r.id ? "Hide report" : "View report"}
                </Button>
              </td>
            </tr>
          ))}
        </Table>
      )}
      {shown === undefined ? null : (
        <pre aria-label="Report" className={styles.report}>
          {shown.report === null ? "No report yet." : JSON.stringify(shown.report, null, 2)}
        </pre>
      )}
    </section>
  );
}

export function Erasure() {
  const [pending, setPending] = useState<Pending[]>([]);
  const [requests, setRequests] = useState<RequestItem[]>([]);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(() => {
    void Promise.all([
      apiGet<{ items: Pending[] }>("/v1/admin/erasure/pending"),
      apiGet<{ items: RequestItem[] }>("/v1/admin/erasure"),
    ]).then(
      ([p, r]) => {
        setPending(p.items);
        setRequests(r.items);
      },
      (e: unknown) => setError(failure(e)),
    );
  }, []);

  useEffect(load, [load]);

  const fail = (m: string) => setError(m);
  const done = () => {
    setError(null);
    load();
  };

  return (
    <div>
      <h1>Erasure</h1>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      <PendingLeavers items={pending} onDone={done} onError={fail} />
      <NewRequest onDone={done} onError={fail} />
      <Requests items={requests} />
    </div>
  );
}

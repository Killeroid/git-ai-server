"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { Table } from "@/components/Table";
import { apiGet, apiSend } from "@/lib/api";
import styles from "./admin.module.css";
import { failure, PersonSearch, useOnce, type Person } from "./common";

// PRV2: the caller's own access windows for person-level data (POST, GET and DELETE /v1/admin/person-access).
type AccessWindow = {
  id: string;
  reason: string;
  person_ids: string[] | null;
  starts_at: string;
  ends_at: string;
};
type Windows = { required: boolean; items: AccessWindow[] };

const DURATIONS = [15, 30, 60, 120, 240, 480];

export function AccessWindows() {
  const [state, setState] = useState<Windows | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [minutes, setMinutes] = useState(60);
  const [onePerson, setOnePerson] = useState(false);
  const [person, setPerson] = useState<Person | null>(null);
  const once = useOnce();

  const load = useCallback(async () => {
    try {
      setState(await apiGet<Windows>("/v1/admin/person-access"));
    } catch (e) {
      setError(failure(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const open = () => {
    once.run(async () => {
      try {
        await apiSend("POST", "/v1/admin/person-access", {
          reason: reason.trim(),
          duration_minutes: minutes,
          ...(onePerson && person !== null ? { person_ids: [person.person_id] } : {}),
        });
        setReason("");
        setError(null);
        await load();
      } catch (e) {
        setError(failure(e));
      }
    });
  };

  const end = (id: string) => {
    once.run(async () => {
      try {
        await apiSend("DELETE", `/v1/admin/person-access/${id}`);
        await load();
      } catch (e) {
        setError(failure(e));
      }
    });
  };

  return (
    <section aria-label="Access windows">
      <h2>Access windows</h2>
      <p>
        {state === null
          ? "Loading…"
          : state.required
            ? "This organization requires a stated reason before an admin reads another person's data or transcripts. Open a window below; each window and each read is recorded in the audit log."
            : "This organization does not require a reason: no access window is needed."}
      </p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {state === null || state.items.length === 0 ? (
        <p>No access window is open.</p>
      ) : (
        <Table caption="Your open access windows" head={["Reason", "Covers", "Ends", "End"]}>
          {state.items.map((w) => (
            <tr key={w.id}>
              <td>{w.reason}</td>
              <td>{w.person_ids === null ? "Everyone" : `${String(w.person_ids.length)} named`}</td>
              <td>{new Date(w.ends_at).toLocaleString()}</td>
              <td>
                <Button variant="secondary" disabled={once.busy} onClick={() => end(w.id)}>
                  End now
                </Button>
              </td>
            </tr>
          ))}
        </Table>
      )}
      <Field
        label="Reason"
        value={reason}
        maxLength={500}
        hint="10 to 500 characters"
        onChange={(e) => setReason(e.target.value)}
        autoComplete="off"
      />
      <div>
        <label htmlFor="access-window-minutes">Window</label>{" "}
        <select
          id="access-window-minutes"
          value={minutes}
          onChange={(e) => setMinutes(Number(e.target.value))}
        >
          {DURATIONS.map((d) => (
            <option key={d} value={d}>
              {d < 60 ? `${String(d)} minutes` : `${String(d / 60)} hour${d === 60 ? "" : "s"}`}
            </option>
          ))}
        </select>{" "}
        <label>
          <input
            type="checkbox"
            checked={onePerson}
            onChange={(e) => {
              setOnePerson(e.target.checked);
              setPerson(null);
            }}
          />{" "}
          One person only
        </label>
      </div>
      {onePerson ? <PersonSearch picked={person} onPick={setPerson} onError={setError} /> : null}
      <div className={styles.actions}>
        <Button
          disabled={once.busy || reason.trim().length < 10 || (onePerson && person === null)}
          onClick={open}
        >
          Open access window
        </Button>
      </div>
    </section>
  );
}

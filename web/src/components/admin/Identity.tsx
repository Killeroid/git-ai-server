"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Table } from "@/components/Table";
import { apiGet, apiSend } from "@/lib/api";
import styles from "./admin.module.css";
import { failure, PersonSearch, useOnce, type Person } from "./common";

// ADM-005, ADM-006, IDN-040, IDN-041 (partly): the identity queue of the request org.
type Email = { email: string; source: string; first_seen_at: string; occurrences: number };
type Github = { github_user_id: string; login: string; first_seen_at: string };
type Queue = { emails: Email[]; github: Github[] };
type Target = { kind: "email"; email: string } | { kind: "github"; github_user_id: string };

const day = (iso: string): string => iso.slice(0, 10);

export function Identity() {
  const [queue, setQueue] = useState<Queue | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [target, setTarget] = useState<Target | null>(null);
  const [person, setPerson] = useState<Person | null>(null);
  const once = useOnce();

  const load = useCallback(async () => {
    try {
      setQueue(await apiGet<Queue>("/v1/admin/identity-queue"));
    } catch (e) {
      setError(failure(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const link = () => {
    if (target === null || person === null) {
      return;
    }
    setError(null);
    setNotice(null);
    once.run(async () => {
      try {
        await apiSend("POST", "/v1/admin/identity-queue/resolve", { ...target, person_id: person.person_id });
        setNotice(`Linked to ${person.display_name}.`);
        setTarget(null);
        setPerson(null);
        await load();
      } catch (e) {
        setError(failure(e));
      }
    });
  };

  const isEmail = (t: Target | null, email: string): boolean => t?.kind === "email" && t.email === email;
  const isLogin = (t: Target | null, id: string): boolean => t?.kind === "github" && t.github_user_id === id;

  return (
    <div>
      <h1>Identity queue</h1>
      <p>
        Emails and GitHub logins that appear in this organisation&apos;s data but belong to nobody yet. Choose
        a row, find the person, and link it. A link made here outranks every automatic one.
      </p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {notice === null ? null : <p role="status">{notice}</p>}

      <section>
        <h2>Unmatched emails</h2>
        {queue === null ? (
          <p aria-busy="true">Loading…</p>
        ) : queue.emails.length === 0 ? (
          <p>No unmatched emails.</p>
        ) : (
          <Table caption="Unmatched emails" head={["Email", "Source", "First seen", "Commits", ""]}>
            {queue.emails.map((e) => (
              <tr key={e.email}>
                <td>{e.email}</td>
                <td>{e.source}</td>
                <td>{day(e.first_seen_at)}</td>
                <td>{e.occurrences}</td>
                <td>
                  <Button
                    variant="secondary"
                    onClick={() => setTarget({ kind: "email", email: e.email })}
                    aria-pressed={isEmail(target, e.email)}
                  >
                    Choose {e.email}
                  </Button>
                </td>
              </tr>
            ))}
          </Table>
        )}
      </section>

      <section>
        <h2>Unmatched GitHub logins</h2>
        {queue === null ? null : queue.github.length === 0 ? (
          <p>No unmatched GitHub logins.</p>
        ) : (
          <Table caption="Unmatched GitHub logins" head={["Login", "First seen", ""]}>
            {queue.github.map((g) => (
              <tr key={g.github_user_id}>
                <td>{g.login}</td>
                <td>{day(g.first_seen_at)}</td>
                <td>
                  <Button
                    variant="secondary"
                    onClick={() => setTarget({ kind: "github", github_user_id: g.github_user_id })}
                    aria-pressed={isLogin(target, g.github_user_id)}
                  >
                    Choose {g.login}
                  </Button>
                </td>
              </tr>
            ))}
          </Table>
        )}
      </section>

      {target === null ? null : (
        <section>
          <h2>Link to a person</h2>
          <PersonSearch picked={person} onPick={setPerson} onError={setError} />
          <div className={styles.actions}>
            <Button disabled={person === null || once.busy} onClick={link}>
              Link
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setTarget(null);
                setPerson(null);
              }}
            >
              Cancel
            </Button>
          </div>
        </section>
      )}
    </div>
  );
}

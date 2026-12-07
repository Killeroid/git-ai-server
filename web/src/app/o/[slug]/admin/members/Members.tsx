"use client";

import { useState, type ChangeEvent, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { Table } from "@/components/Table";
import styles from "@/components/admin/admin.module.css";
import { Dialog, failure, PersonSearch, useOnce, type Person } from "@/components/admin/common";
import { apiSend } from "@/lib/api";

// ORG-017: invite one person, import a CSV (all or nothing, with a result for every row) and remove a membership.
// The wire shapes are those of server/packages/api/src/routes/directory_admin.ts (09 section 10 G35 item 5, G39 item 9).
type Role = "member" | "manager" | "admin";
type Invited = { person_id: string; created: boolean; membership_added: boolean };
type RowResult = {
  row: number;
  email: string;
  status: "ok" | "created" | "added" | "already_member" | "error";
  error?: string;
};
type Imported = { committed: boolean; results: RowResult[] };

const ROLES: Role[] = ["member", "manager", "admin"];
const toRole = (v: string): Role => (v === "admin" ? "admin" : v === "manager" ? "manager" : "member");

const STATUS_TEXT: Record<RowResult["status"], string> = {
  ok: "Ready",
  created: "Invited (new person)",
  added: "Added",
  already_member: "Already a member",
  error: "Error",
};

function Invite({ onError }: { onError: (m: string | null) => void }) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>("member");
  const [teams, setTeams] = useState("");
  const [done, setDone] = useState<string | null>(null);
  const once = useOnce();

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    const names = teams
      .split(";")
      .map((t) => t.trim())
      .filter((t) => t !== "");
    once.run(async () => {
      try {
        onError(null);
        const r = await apiSend<Invited>("POST", "/v1/admin/invites", {
          email: email.trim(),
          ...(name.trim() === "" ? {} : { name: name.trim() }),
          role,
          ...(names.length > 0 ? { teams: names } : {}),
        });
        setDone(
          r.membership_added
            ? `${email.trim()} is now a member and has been emailed.`
            : `${email.trim()} is a member already; nothing changed.`,
        );
        setEmail("");
        setName("");
        setTeams("");
      } catch (err) {
        setDone(null);
        onError(failure(err));
      }
    });
  };

  return (
    <section>
      <h2>Invite a person</h2>
      <form onSubmit={submit} className={styles.form}>
        <Field label="Email" type="email" required value={email} onChange={(e) => setEmail(e.target.value)} />
        <Field label="Name (optional)" value={name} onChange={(e) => setName(e.target.value)} />
        <label>
          Role
          <select className={styles.select} value={role} onChange={(e) => setRole(toRole(e.target.value))}>
            {ROLES.map((r) => (
              <option key={r} value={r}>
                {r}
              </option>
            ))}
          </select>
        </label>
        <Field
          label="Teams (optional)"
          hint="Names of existing teams, separated by semicolons."
          value={teams}
          onChange={(e) => setTeams(e.target.value)}
        />
        <div>
          <Button type="submit" disabled={once.busy}>
            Invite
          </Button>
        </div>
      </form>
      {done === null ? null : <p role="status">{done}</p>}
    </section>
  );
}

function ImportCsv({ onError }: { onError: (m: string | null) => void }) {
  const [csv, setCsv] = useState("");
  const [result, setResult] = useState<Imported | null>(null);
  const once = useOnce();

  const choose = (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (file === undefined) {
      return;
    }
    void file.text().then(
      (text) => {
        setCsv(text);
        setResult(null);
      },
      () => onError("The file could not be read."),
    );
  };

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    once.run(async () => {
      try {
        onError(null);
        setResult(await apiSend<Imported>("POST", "/v1/admin/invites/import", { csv }));
      } catch (err) {
        setResult(null);
        onError(failure(err));
      }
    });
  };

  return (
    <section>
      <h2>Import a CSV</h2>
      <p className={styles.muted}>
        Columns: email, name, role, teams (team names separated by semicolons), at most 5,000 rows. If one row
        is wrong, nothing is imported.
      </p>
      <form onSubmit={submit} className={styles.form}>
        <label>
          CSV file
          <input type="file" accept=".csv,text/csv" onChange={choose} />
        </label>
        <Button type="submit" disabled={once.busy || csv.trim() === ""}>
          Import
        </Button>
      </form>
      {result === null ? null : (
        <>
          <p role="status" className={result.committed ? styles.ok : styles.bad}>
            {result.committed
              ? "Imported."
              : "Nothing was imported. Fix the rows marked Error and upload the file again."}
          </p>
          <Table caption="Import results" head={["Row", "Email", "Result", "Detail"]}>
            {result.results.map((r) => (
              <tr key={r.row}>
                <td>{r.row}</td>
                <td>{r.email}</td>
                <td>{STATUS_TEXT[r.status]}</td>
                <td>{r.error ?? ""}</td>
              </tr>
            ))}
          </Table>
        </>
      )}
    </section>
  );
}

function Remove({ onError }: { onError: (m: string | null) => void }) {
  const [person, setPerson] = useState<Person | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [done, setDone] = useState<string | null>(null);
  const once = useOnce();

  const remove = () => {
    if (person === null) {
      return;
    }
    once.run(async () => {
      try {
        onError(null);
        await apiSend("DELETE", `/v1/admin/memberships/${person.person_id}`);
        setDone(`${person.display_name} is being removed from this organisation.`);
        setPerson(null);
        setConfirming(false);
      } catch (err) {
        setConfirming(false);
        onError(failure(err));
      }
    });
  };

  return (
    <section>
      <h2>Remove a member</h2>
      <p className={styles.muted}>
        Removing a member takes them out of this organisation and its teams. Their credentials are revoked
        only when they belong to no other organisation.
      </p>
      <PersonSearch
        picked={person}
        onPick={(p) => {
          setPerson(p);
          setConfirming(false);
          setDone(null);
        }}
        onError={onError}
      />
      {person === null ? null : confirming ? (
        <Dialog title={`Remove ${person.display_name}?`}>
          <div className={styles.actions}>
            <Button variant="danger" disabled={once.busy} onClick={remove}>
              Remove
            </Button>
            <Button variant="secondary" onClick={() => setConfirming(false)}>
              Cancel
            </Button>
          </div>
        </Dialog>
      ) : (
        <Button variant="danger" onClick={() => setConfirming(true)}>
          Remove from this organisation
        </Button>
      )}
      {done === null ? null : <p role="status">{done}</p>}
    </section>
  );
}

export function Members() {
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      <h1>Members</h1>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      <Invite onError={setError} />
      <ImportCsv onError={setError} />
      <Remove onError={setError} />
    </div>
  );
}

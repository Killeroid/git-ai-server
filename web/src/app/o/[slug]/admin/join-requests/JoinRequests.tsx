"use client";

import { useCallback, useEffect, useState, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { Table } from "@/components/Table";
import styles from "@/components/admin/admin.module.css";
import { Dialog, failure, useOnce } from "@/components/admin/common";
import { apiGet, apiSend } from "@/lib/api";

// ORG-018 (allowed domains and the list), ORG-019 (the decision), ORG-022 and ORG-023 (what happens to held uploads).
// Wire shapes: server/packages/api/src/routes/directory_admin.ts.
type Role = "member" | "manager" | "admin";
type Status = "pending" | "approved" | "rejected" | "expired";
type Item = {
  id: string;
  person_id: string;
  display_name: string;
  email: string;
  status: Status;
  requested_at: string;
  decided_at: string | null;
  reason: string | null;
  held_batches: number;
  held_bytes: number;
  held_until: string | null;
};
type Decision = { status: string; release?: string; held_batches?: number; message?: string };

const ROLES: Role[] = ["member", "manager", "admin"];
const toRole = (v: string): Role => (v === "admin" ? "admin" : v === "manager" ? "manager" : "member");
const FILTERS: (Status | "all")[] = ["pending", "approved", "rejected", "expired", "all"];
const toFilter = (v: string): Status | "all" =>
  v === "approved" || v === "rejected" || v === "expired" || v === "all" ? v : "pending";

const day = (iso: string): string => iso.slice(0, 10);
const size = (bytes: number): string =>
  bytes < 1024 * 1024
    ? `${String(Math.max(1, Math.round(bytes / 1024)))} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;

function Domains({ onError }: { onError: (m: string | null) => void }) {
  const [items, setItems] = useState<{ domain: string; status: "pending" | "approved" }[] | null>(null);
  const [domain, setDomain] = useState("");
  const once = useOnce();

  const load = useCallback(() => {
    apiGet<{ items: { domain: string; status: "pending" | "approved" }[] }>("/v1/admin/email-domains").then(
      (r) => setItems(r.items),
      (err: unknown) => onError(failure(err)),
    );
  }, [onError]);
  useEffect(load, [load]);

  const add = (e: SyntheticEvent) => {
    e.preventDefault();
    once.run(async () => {
      try {
        onError(null);
        await apiSend("POST", "/v1/admin/email-domains", { domain: domain.trim() });
        setDomain("");
        load();
      } catch (err) {
        onError(failure(err));
      }
    });
  };
  const remove = (d: string) => {
    once.run(async () => {
      try {
        onError(null);
        await apiSend("DELETE", `/v1/admin/email-domains/${encodeURIComponent(d)}`);
        load();
      } catch (err) {
        onError(failure(err));
      }
    });
  };

  return (
    <section>
      <h2>Allowed email domains</h2>
      <p className={styles.muted}>
        Someone who signs in with an address in one of these domains and belongs to no organisation asks to
        join this one. An administrator approves or rejects each request. A domain belongs to one
        organisation.
      </p>
      {items === null ? (
        <p aria-busy="true">Loading…</p>
      ) : items.length === 0 ? (
        <p>No domains yet.</p>
      ) : (
        <ul className={styles.list} aria-label="Allowed domains">
          {items.map((d) => (
            <li key={d.domain}>
              <span className={styles.mono}>{d.domain}</span>
              <span className={d.status === "pending" ? styles.warn : styles.ok}>
                {d.status === "pending" ? "Waiting for platform approval" : "Approved"}
              </span>
              <Button variant="secondary" disabled={once.busy} onClick={() => remove(d.domain)}>
                Remove {d.domain}
              </Button>
            </li>
          ))}
        </ul>
      )}
      <form onSubmit={add} className={styles.form}>
        <Field
          label="Add a domain"
          placeholder="example.com"
          required
          value={domain}
          onChange={(e) => setDomain(e.target.value)}
        />
        <div>
          <Button type="submit" disabled={once.busy}>
            Add domain
          </Button>
        </div>
      </form>
    </section>
  );
}

function Requests({ onError }: { onError: (m: string | null) => void }) {
  const [filter, setFilter] = useState<Status | "all">("pending");
  const [items, setItems] = useState<Item[] | null>(null);
  const [open, setOpen] = useState<{ id: string; mode: "approve" | "reject" } | null>(null);
  const [role, setRole] = useState<Role>("member");
  const [teams, setTeams] = useState("");
  const [reason, setReason] = useState("");
  const [notice, setNotice] = useState<string | null>(null);
  const once = useOnce();

  const load = useCallback(() => {
    apiGet<{ items: Item[] }>(`/v1/admin/join-requests${filter === "all" ? "" : `?status=${filter}`}`).then(
      (r) => setItems(r.items),
      (err: unknown) => onError(failure(err)),
    );
  }, [filter, onError]);
  useEffect(load, [load]);

  const decide = (item: Item, mode: "approve" | "reject") => {
    const names = teams
      .split(";")
      .map((t) => t.trim())
      .filter((t) => t !== "");
    once.run(async () => {
      try {
        onError(null);
        const body =
          mode === "approve"
            ? { role, ...(names.length > 0 ? { teams: names } : {}) }
            : reason.trim() === ""
              ? {}
              : { reason: reason.trim() };
        const r = await apiSend<Decision>("POST", `/v1/admin/join-requests/${item.id}/${mode}`, body);
        setNotice(
          mode === "approve"
            ? `${item.display_name} was approved. ${r.message ?? ""}`.trim()
            : `${item.display_name} was rejected. Their held uploads are being deleted.`,
        );
        setOpen(null);
        setTeams("");
        setReason("");
        load();
      } catch (err) {
        setOpen(null);
        onError(failure(err));
      }
    });
  };

  return (
    <section>
      <h2>Requests</h2>
      <label>
        Show{" "}
        <select
          className={styles.select}
          value={filter}
          onChange={(e) => setFilter(toFilter(e.target.value))}
        >
          {FILTERS.map((f) => (
            <option key={f} value={f}>
              {f}
            </option>
          ))}
        </select>
      </label>
      {notice === null ? null : <p role="status">{notice}</p>}
      {items === null ? (
        <p aria-busy="true">Loading…</p>
      ) : items.length === 0 ? (
        <p>No requests.</p>
      ) : (
        <Table caption="Join requests" head={["Person", "Requested", "Status", "Held uploads", ""]}>
          {items.map((item) => (
            <tr key={item.id}>
              <td>
                {item.display_name}
                <br />
                <span className={styles.muted}>{item.email}</span>
              </td>
              <td>{day(item.requested_at)}</td>
              <td>
                {item.status}
                {item.reason === null ? null : (
                  <>
                    <br />
                    <span className={styles.muted}>{item.reason}</span>
                  </>
                )}
              </td>
              <td>
                {item.held_batches === 0
                  ? "None"
                  : `${String(item.held_batches)} (${size(item.held_bytes)})${item.held_until === null ? "" : `, kept until ${day(item.held_until)}`}`}
              </td>
              <td>
                {item.status === "pending" || item.status === "expired" ? (
                  open?.id === item.id ? (
                    <Dialog
                      title={
                        open.mode === "approve"
                          ? `Approve ${item.display_name}`
                          : `Reject ${item.display_name}`
                      }
                    >
                      {open.mode === "approve" ? (
                        <div className={styles.form}>
                          <label>
                            Role
                            <select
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
                          </label>
                          <Field
                            label="Teams (optional)"
                            hint="Names of existing teams, separated by semicolons."
                            value={teams}
                            onChange={(e) => setTeams(e.target.value)}
                          />
                          {item.status === "expired" ? (
                            <p className={styles.warn}>
                              This request expired, so the uploads it held are gone and nothing will be
                              released.
                            </p>
                          ) : null}
                        </div>
                      ) : (
                        <Field
                          label="Reason (optional, sent to the person)"
                          value={reason}
                          onChange={(e) => setReason(e.target.value)}
                        />
                      )}
                      <div className={styles.actions}>
                        <Button
                          variant={open.mode === "approve" ? "primary" : "danger"}
                          disabled={once.busy}
                          onClick={() => decide(item, open.mode)}
                        >
                          {open.mode === "approve" ? "Approve" : "Reject"}
                        </Button>
                        <Button variant="secondary" onClick={() => setOpen(null)}>
                          Cancel
                        </Button>
                      </div>
                    </Dialog>
                  ) : (
                    <span className={styles.actions}>
                      <Button onClick={() => setOpen({ id: item.id, mode: "approve" })}>Approve</Button>
                      <Button variant="secondary" onClick={() => setOpen({ id: item.id, mode: "reject" })}>
                        Reject
                      </Button>
                    </span>
                  )
                ) : null}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </section>
  );
}

export function JoinRequests() {
  const [error, setError] = useState<string | null>(null);
  return (
    <div>
      <h1>Join requests</h1>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      <Requests onError={setError} />
      <Domains onError={setError} />
    </div>
  );
}

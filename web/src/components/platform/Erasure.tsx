"use client";

import { useCallback, useEffect, useState, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { Table } from "@/components/Table";
import { Dialog, failure, useOnce } from "@/components/admin/common";
import { apiGet, apiSend } from "@/lib/api";
import styles from "../admin/admin.module.css";

// G37 item 6: deployment-wide erasure. An org admin's request for scope "all" waits here for a superuser; a superuser can also
// start one directly. Approval runs the deletion in every org; a rejection runs nothing and keeps the reason.
type Request = {
  id: string;
  person_id: string;
  mode: "leaver" | "erasure";
  scope: "org" | "all";
  status: string;
  created_at: string;
  report: unknown;
};

const STATUSES = ["", "awaiting_platform", "queued", "running", "done", "failed"] as const;

export function Erasure() {
  const [items, setItems] = useState<Request[] | null>(null);
  const [status, setStatus] = useState<string>("awaiting_platform");
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [rejecting, setRejecting] = useState<string | null>(null);
  const [reason, setReason] = useState("");
  const [confirmStart, setConfirmStart] = useState(false);
  const [personId, setPersonId] = useState("");
  const [mode, setMode] = useState<"leaver" | "erasure">("erasure");
  const once = useOnce();

  const load = useCallback(async () => {
    try {
      const q = status === "" ? "" : `?status=${status}`;
      setItems((await apiGet<{ items: Request[] }>(`/v1/platform/erasure-requests${q}`)).items);
    } catch (e) {
      setError(failure(e));
    }
  }, [status]);

  useEffect(() => {
    void load();
  }, [load]);

  const run = (done: string, job: () => Promise<unknown>) => {
    setError(null);
    setNotice(null);
    once.run(async () => {
      try {
        await job();
        setNotice(done);
        await load();
      } catch (e) {
        setError(failure(e));
      }
    });
  };

  const start = (e: SyntheticEvent) => {
    e.preventDefault();
    if (personId.trim() === "") {
      setError("Enter the person id.");
      return;
    }
    setConfirmStart(true);
  };

  return (
    <div>
      <h1>Platform erasure</h1>
      <p>
        Erasure deletes or pseudonymises a person&apos;s rows in every org. Notes content is untouched. It
        cannot be undone.
      </p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {notice === null ? null : <p role="status">{notice}</p>}
      <label htmlFor="erasure-status">Show requests with status</label>{" "}
      <select
        id="erasure-status"
        className={styles.select}
        value={status}
        onChange={(e) => setStatus(e.target.value)}
      >
        {STATUSES.map((s) => (
          <option key={s} value={s}>
            {s === "" ? "any" : s}
          </option>
        ))}
      </select>
      {items === null ? (
        <p aria-busy="true">Loading…</p>
      ) : (
        <Table caption="Erasure requests" head={["Requested", "Person", "Mode", "Scope", "Status", ""]}>
          {items.map((r) => (
            <tr key={r.id}>
              <td>{r.created_at}</td>
              <td className={styles.mono}>{r.person_id}</td>
              <td>{r.mode}</td>
              <td>{r.scope}</td>
              <td>{r.status}</td>
              <td>
                {r.status === "awaiting_platform" ? (
                  <div className={styles.actions}>
                    <Button
                      variant="danger"
                      disabled={once.busy}
                      onClick={() =>
                        run("Approved: the erasure is queued.", () =>
                          apiSend("POST", `/v1/platform/erasure-requests/${r.id}/approve`),
                        )
                      }
                    >
                      Approve {r.person_id}
                    </Button>
                    <Button variant="secondary" disabled={once.busy} onClick={() => setRejecting(r.id)}>
                      Reject {r.person_id}
                    </Button>
                  </div>
                ) : null}
              </td>
            </tr>
          ))}
        </Table>
      )}
      {rejecting === null ? null : (
        <Dialog title="Reject this request">
          <Field
            label="Reason (optional)"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            autoComplete="off"
          />
          <div className={styles.actions}>
            <Button
              disabled={once.busy}
              onClick={() => {
                const id = rejecting;
                setRejecting(null);
                run("Rejected.", () =>
                  apiSend(
                    "POST",
                    `/v1/platform/erasure-requests/${id}/reject`,
                    reason.trim() === "" ? {} : { reason: reason.trim() },
                  ),
                );
                setReason("");
              }}
            >
              Confirm rejection
            </Button>
            <Button variant="secondary" onClick={() => setRejecting(null)}>
              Cancel
            </Button>
          </div>
        </Dialog>
      )}
      <section>
        <h2>Start a deployment-wide erasure</h2>
        <form onSubmit={start} className={styles.form}>
          <Field
            label="Person id"
            value={personId}
            onChange={(e) => setPersonId(e.target.value)}
            autoComplete="off"
          />
          <label htmlFor="erasure-mode">Mode</label>
          <select
            id="erasure-mode"
            className={styles.select}
            value={mode}
            onChange={(e) => setMode(e.target.value === "leaver" ? "leaver" : "erasure")}
          >
            <option value="erasure">Erase the person&apos;s data</option>
            <option value="leaver">Leaver: revoke access, keep data</option>
          </select>
          <div className={styles.actions}>
            <Button type="submit" variant="danger" disabled={once.busy}>
              Start erasure
            </Button>
          </div>
        </form>
        {confirmStart ? (
          <Dialog title="Start this erasure in every org?">
            <p>This is audit-logged and cannot be undone.</p>
            <div className={styles.actions}>
              <Button
                variant="danger"
                disabled={once.busy}
                onClick={() => {
                  setConfirmStart(false);
                  run("Erasure queued.", () =>
                    apiSend("POST", "/v1/platform/erasure", { person_id: personId.trim(), mode }),
                  );
                  setPersonId("");
                }}
              >
                Confirm erasure
              </Button>
              <Button variant="secondary" onClick={() => setConfirmStart(false)}>
                Cancel
              </Button>
            </div>
          </Dialog>
        ) : null}
      </section>
    </div>
  );
}

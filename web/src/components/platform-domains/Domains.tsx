"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Table } from "@/components/Table";
import styles from "@/components/admin/admin.module.css";
import { Dialog, failure, useOnce } from "@/components/admin/common";
import { apiGet, apiSend } from "@/lib/api";

// ORG-018, TS31 item 1: the email domains orgs have claimed. A pending claim holds the domain but does nothing until a
// superuser or operator approves it; rejecting deletes the claim and frees the domain. Wire shapes:
// server/packages/api/src/routes/platform.ts (`/v1/platform/email-domain-claims`).
type Claim = {
  domain: string;
  status: "pending" | "approved";
  org_id: string;
  org_slug: string;
  org_name: string;
  decided_at: string | null;
};
type Filter = "pending" | "approved" | "all";

const FILTERS: Filter[] = ["pending", "approved", "all"];
const toFilter = (v: string): Filter => (v === "approved" || v === "all" ? v : "pending");

export function Domains() {
  const [filter, setFilter] = useState<Filter>("pending");
  const [items, setItems] = useState<Claim[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const once = useOnce();

  const load = useCallback(() => {
    apiGet<{ items: Claim[] }>(
      `/v1/platform/email-domain-claims${filter === "all" ? "" : `?status=${filter}`}`,
    ).then(
      (r) => setItems(r.items),
      (err: unknown) => setError(failure(err)),
    );
  }, [filter]);
  useEffect(load, [load]);

  const decide = (claim: Claim, action: "approve" | "reject") => {
    once.run(async () => {
      try {
        setError(null);
        await apiSend(
          "POST",
          `/v1/platform/email-domain-claims/${encodeURIComponent(claim.domain)}/${action}`,
        );
        setNotice(
          action === "approve"
            ? `${claim.domain} is approved for ${claim.org_name}.`
            : claim.status === "approved"
              ? `${claim.domain} was revoked; the domain is free again.`
              : `The claim on ${claim.domain} was rejected; the domain is free again.`,
        );
        setRevoking(null);
        load();
      } catch (err) {
        setError(failure(err));
      }
    });
  };

  return (
    <div>
      <h1>Email domain claims</h1>
      <p className={styles.muted}>
        People who sign in with an address in an approved domain and belong to no organisation ask to join the
        claiming organisation. Approve a claim only when the organisation really owns the domain.
      </p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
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
        <p>No claims.</p>
      ) : (
        <Table caption="Domain claims" head={["Domain", "Organisation", "Status", ""]}>
          {items.map((c) => (
            <tr key={c.domain}>
              <td className={styles.mono}>{c.domain}</td>
              <td>{c.org_name}</td>
              <td>{c.status}</td>
              <td>
                {revoking === c.domain ? (
                  <Dialog title={`Revoke ${c.domain}?`}>
                    <p>
                      New people who sign in with an address in {c.domain} will no longer be able to use a
                      code or ask to join {c.org_name}. People who are members already are not affected.
                    </p>
                    <div className={styles.actions}>
                      <Button variant="danger" disabled={once.busy} onClick={() => decide(c, "reject")}>
                        Revoke
                      </Button>
                      <Button variant="secondary" onClick={() => setRevoking(null)}>
                        Cancel
                      </Button>
                    </div>
                  </Dialog>
                ) : (
                  <span className={styles.actions}>
                    {c.status === "pending" ? (
                      <>
                        <Button disabled={once.busy} onClick={() => decide(c, "approve")}>
                          Approve {c.domain}
                        </Button>
                        <Button variant="danger" disabled={once.busy} onClick={() => decide(c, "reject")}>
                          Reject {c.domain}
                        </Button>
                      </>
                    ) : (
                      <Button variant="danger" onClick={() => setRevoking(c.domain)}>
                        Revoke {c.domain}
                      </Button>
                    )}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
    </div>
  );
}

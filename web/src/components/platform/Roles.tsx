"use client";

import { useCallback, useEffect, useState, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { Table } from "@/components/Table";
import { failure, useOnce } from "@/components/admin/common";
import { apiGet, apiSend } from "@/lib/api";
import styles from "../admin/admin.module.css";

// ORG-009: platform role grants. Grants from an Entra group or from PLATFORM_SUPERUSER_EMAILS cannot be removed here
// (change the group or the variable); the last superuser grant is always kept.
type Role = "superuser" | "operator" | "analyst";
type Grant = {
  id: string;
  person_id: string;
  email: string;
  display_name: string;
  role: Role;
  org_ids: string[] | null;
  source: "entra" | "manual" | "env";
};
type Org = { id: string; name: string };

const ROLES: Role[] = ["superuser", "operator", "analyst"];
const toRole = (v: string): Role => (v === "superuser" || v === "operator" ? v : "analyst");

export function Roles() {
  const [grants, setGrants] = useState<Grant[] | null>(null);
  const [orgs, setOrgs] = useState<Org[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<Role>("analyst");
  const [scope, setScope] = useState<string[]>([]);
  const once = useOnce();

  const load = useCallback(async () => {
    try {
      setGrants((await apiGet<{ items: Grant[] }>("/v1/platform/roles")).items);
      setOrgs((await apiGet<{ items: Org[] }>("/v1/platform/orgs")).items);
    } catch (e) {
      setError(failure(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const grant = (e: SyntheticEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    if (email.trim() === "") {
      setError("Enter the email of the person.");
      return;
    }
    once.run(async () => {
      try {
        await apiSend("POST", "/v1/platform/roles", {
          email: email.trim(),
          role,
          ...(role === "superuser" || scope.length === 0 ? {} : { org_ids: scope }),
        });
        setEmail("");
        setNotice("Role granted.");
        await load();
      } catch (err) {
        setError(failure(err));
      }
    });
  };

  const revoke = (g: Grant) => {
    setError(null);
    setNotice(null);
    once.run(async () => {
      try {
        await apiSend("DELETE", `/v1/platform/roles/${g.id}`);
        setNotice("Role removed.");
        await load();
      } catch (err) {
        setError(failure(err));
      }
    });
  };

  const orgName = (id: string): string => orgs.find((o) => o.id === id)?.name ?? id;

  return (
    <div>
      <h1>Platform roles</h1>
      <p>
        A <strong>superuser</strong> can do everything, including org admin work in every org. An{" "}
        <strong>operator</strong> sets the deployment up and sees health, but no org data. An{" "}
        <strong>analyst</strong> reads the platform overview and org data in the orgs the grant names, and
        cannot change settings.
      </p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {notice === null ? null : <p role="status">{notice}</p>}
      {grants === null ? (
        <p aria-busy="true">Loading…</p>
      ) : (
        <Table caption="Platform role grants" head={["Person", "Role", "Orgs", "Source", ""]}>
          {grants.map((g) => (
            <tr key={g.id}>
              <td>
                {g.display_name} ({g.email})
              </td>
              <td>{g.role}</td>
              <td>{g.org_ids === null ? "All orgs" : g.org_ids.map(orgName).join(", ")}</td>
              <td>{g.source}</td>
              <td>
                {g.source === "manual" ? (
                  <Button variant="danger" disabled={once.busy} onClick={() => revoke(g)}>
                    Remove {g.role} of {g.email}
                  </Button>
                ) : (
                  <span className={styles.muted}>
                    Change the {g.source === "entra" ? "Entra group" : "variable"}
                  </span>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
      <section>
        <h2>Grant a role</h2>
        <form onSubmit={grant} className={styles.form}>
          <Field
            label="Email of the person"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            autoComplete="off"
          />
          <label htmlFor="grant-role">Role</label>
          <select
            id="grant-role"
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
          {role === "superuser" ? null : (
            <fieldset>
              <legend>Orgs (none ticked: every org)</legend>
              {orgs.map((o) => (
                <label key={o.id} style={{ display: "block" }}>
                  <input
                    type="checkbox"
                    checked={scope.includes(o.id)}
                    onChange={(e) =>
                      setScope(e.target.checked ? [...scope, o.id] : scope.filter((x) => x !== o.id))
                    }
                  />{" "}
                  {o.name}
                </label>
              ))}
            </fieldset>
          )}
          <div className={styles.actions}>
            <Button type="submit" disabled={once.busy}>
              Grant role
            </Button>
          </div>
        </form>
      </section>
    </div>
  );
}

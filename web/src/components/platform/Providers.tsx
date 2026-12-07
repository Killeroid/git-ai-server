"use client";

import { useCallback, useEffect, useState, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { Table } from "@/components/Table";
import { failure, useOnce } from "@/components/admin/common";
import { apiGet, apiSend } from "@/lib/api";
import styles from "../admin/admin.module.css";

// IDN-042: sign-in providers (OpenID Connect). The client secret is stored encrypted and never shown again; an empty
// secret field on an edit keeps the stored one. A provider an org uses cannot be removed.
type Provider = {
  id: string;
  name: string;
  issuer_url: string;
  client_id: string;
  scopes: string;
  has_secret: boolean;
};

const EMPTY = { id: "", name: "", issuer_url: "", client_id: "", client_secret: "" };

export function Providers() {
  const [items, setItems] = useState<Provider[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [form, setForm] = useState(EMPTY);
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const once = useOnce();

  const load = useCallback(async () => {
    try {
      setItems((await apiGet<{ items: Provider[] }>("/v1/platform/oidc-providers")).items);
    } catch (e) {
      setError(failure(e));
    }
  }, []);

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

  const add = (e: SyntheticEvent) => {
    e.preventDefault();
    if ([form.id, form.name, form.issuer_url, form.client_id].some((v) => v.trim() === "")) {
      setError("Enter an id, a name, an issuer URL and a client id.");
      return;
    }
    run("Provider added.", async () => {
      await apiSend("POST", "/v1/platform/oidc-providers", {
        id: form.id.trim(),
        name: form.name.trim(),
        issuer_url: form.issuer_url.trim(),
        client_id: form.client_id.trim(),
        ...(form.client_secret === "" ? {} : { client_secret: form.client_secret }),
      });
      setForm(EMPTY);
    });
  };

  return (
    <div>
      <h1>Sign-in providers</h1>
      <p>
        Each org signs in with the provider chosen on the orgs page. The api may call the hosts of every
        provider listed here, so adding a provider needs no firewall change.
      </p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {notice === null ? null : <p role="status">{notice}</p>}
      {items === null ? (
        <p aria-busy="true">Loading…</p>
      ) : (
        <Table caption="OIDC providers" head={["Id", "Name", "Issuer", "Client id", "Secret", ""]}>
          {items.map((p) => (
            <tr key={p.id}>
              <td className={styles.mono}>{p.id}</td>
              <td>{p.name}</td>
              <td className={styles.mono}>{p.issuer_url}</td>
              <td className={styles.mono}>{p.client_id}</td>
              <td>
                {p.has_secret ? "Stored" : "None"}
                {p.id === "entra-default" ? null : (
                  <div className={styles.actions}>
                    <input
                      type="password"
                      aria-label={`New secret for ${p.id}`}
                      className={styles.select}
                      autoComplete="off"
                      value={secrets[p.id] ?? ""}
                      onChange={(e) => setSecrets({ ...secrets, [p.id]: e.target.value })}
                    />
                    <Button
                      variant="secondary"
                      disabled={once.busy || (secrets[p.id] ?? "") === ""}
                      onClick={() =>
                        run("Secret replaced.", async () => {
                          await apiSend("PATCH", `/v1/platform/oidc-providers/${p.id}`, {
                            client_secret: secrets[p.id],
                          });
                          setSecrets({ ...secrets, [p.id]: "" });
                        })
                      }
                    >
                      Replace secret of {p.id}
                    </Button>
                  </div>
                )}
              </td>
              <td>
                {p.id === "entra-default" ? null : (
                  <Button
                    variant="danger"
                    disabled={once.busy}
                    onClick={() =>
                      run("Provider removed.", () => apiSend("DELETE", `/v1/platform/oidc-providers/${p.id}`))
                    }
                  >
                    Remove {p.id}
                  </Button>
                )}
              </td>
            </tr>
          ))}
        </Table>
      )}
      <section>
        <h2>Add a provider</h2>
        <form onSubmit={add} className={styles.form}>
          <Field
            label="Id"
            hint="3 to 40 lowercase letters, digits and dashes"
            value={form.id}
            onChange={(e) => setForm({ ...form, id: e.target.value })}
            autoComplete="off"
          />
          <Field
            label="Name"
            value={form.name}
            onChange={(e) => setForm({ ...form, name: e.target.value })}
            autoComplete="off"
          />
          <Field
            label="Issuer URL"
            value={form.issuer_url}
            onChange={(e) => setForm({ ...form, issuer_url: e.target.value })}
            autoComplete="off"
          />
          <Field
            label="Client id"
            value={form.client_id}
            onChange={(e) => setForm({ ...form, client_id: e.target.value })}
            autoComplete="off"
          />
          <Field
            label="Client secret"
            type="password"
            hint="Stored encrypted; never shown again."
            value={form.client_secret}
            onChange={(e) => setForm({ ...form, client_secret: e.target.value })}
            autoComplete="off"
          />
          <div className={styles.actions}>
            <Button type="submit" disabled={once.busy}>
              Add provider
            </Button>
          </div>
        </form>
      </section>
    </div>
  );
}

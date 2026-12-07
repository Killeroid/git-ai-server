"use client";

import { useCallback, useEffect, useState, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { failure, useOnce } from "@/components/admin/common";
import { apiGet, apiSend } from "@/lib/api";
import styles from "../admin/admin.module.css";

// ORG-001 (create and rename), ORG-013 (move an installation), IDN-042 (an org's sign-in provider): orgs with their
// GitHub installations and Entra groups. Creating a second org needs OTEL_AUTHENTICATOR=proxy (409 otel_proxy_required).
type Org = {
  id: string;
  name: string;
  slug: string;
  is_default: boolean;
  directory_source: "entra" | "manual";
  oidc_provider_id: string | null;
  entra_groups: { group_id: string; priority: number }[];
  installations: { id: string; account_login: string; provider: string }[];
};
type Provider = { id: string; name: string };

export function Orgs() {
  const [orgs, setOrgs] = useState<Org[] | null>(null);
  const [providers, setProviders] = useState<Provider[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [renames, setRenames] = useState<Record<string, string>>({});
  const [groups, setGroups] = useState<Record<string, { group: string; priority: string }>>({});
  const once = useOnce();

  const load = useCallback(async () => {
    try {
      setOrgs((await apiGet<{ items: Org[] }>("/v1/platform/orgs")).items);
      setProviders((await apiGet<{ items: Provider[] }>("/v1/platform/oidc-providers")).items);
    } catch (e) {
      setError(failure(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const act = (done: string, job: () => Promise<unknown>) => {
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

  const create = (e: SyntheticEvent) => {
    e.preventDefault();
    if (name.trim() === "") {
      setError("Enter a name for the org.");
      return;
    }
    act("Org created.", async () => {
      await apiSend("POST", "/v1/platform/orgs", {
        name: name.trim(),
        ...(slug.trim() === "" ? {} : { slug: slug.trim() }),
      });
      setName("");
      setSlug("");
    });
  };

  return (
    <div>
      <h1>Platform orgs</h1>
      <p>
        An org is one set of people, repos and settings. A GitHub installation belongs to exactly one org;
        moving it moves its repos and their rows to the other org (queued as a background job). Orgs cannot be
        deleted.
      </p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {notice === null ? null : <p role="status">{notice}</p>}

      {orgs === null ? (
        <p aria-busy="true">Loading…</p>
      ) : (
        orgs.map((o) => (
          <section key={o.id} className={styles.setting} aria-label={`Org ${o.name}`}>
            <h2>
              {o.name} <span className={styles.badge}>{o.slug}</span>{" "}
              {o.is_default ? <span className={styles.badge}>default</span> : null}
            </h2>
            <div className={styles.actions}>
              <Field
                label={`New name for ${o.slug}`}
                value={renames[o.id] ?? ""}
                onChange={(e) => setRenames({ ...renames, [o.id]: e.target.value })}
              />
              <Button
                variant="secondary"
                disabled={once.busy || (renames[o.id] ?? "").trim() === ""}
                onClick={() =>
                  act("Org renamed.", () =>
                    apiSend("PATCH", `/v1/platform/orgs/${o.id}`, { name: (renames[o.id] ?? "").trim() }),
                  )
                }
              >
                Rename {o.slug}
              </Button>
            </div>
            <p>
              <label htmlFor={`provider-${o.id}`}>Sign-in provider of {o.slug}</label>{" "}
              <select
                id={`provider-${o.id}`}
                className={styles.select}
                value={o.oidc_provider_id ?? ""}
                onChange={(e) =>
                  act("Provider changed.", () =>
                    apiSend("PATCH", `/v1/platform/orgs/${o.id}`, {
                      oidc_provider_id: e.target.value === "" ? null : e.target.value,
                    }),
                  )
                }
              >
                <option value="">None</option>
                {providers.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            </p>
            <h3>Entra groups</h3>
            {o.entra_groups.length === 0 ? (
              <p className={styles.muted}>No group maps to this org.</p>
            ) : (
              <ul className={styles.list}>
                {o.entra_groups.map((g) => (
                  <li key={g.group_id}>
                    <span className={styles.mono}>{g.group_id}</span> (priority {g.priority}; lower wins the
                    home org)
                    <Button
                      variant="secondary"
                      disabled={once.busy}
                      onClick={() =>
                        act("Group removed.", () =>
                          apiSend(
                            "DELETE",
                            `/v1/platform/orgs/${o.id}/entra-groups/${encodeURIComponent(g.group_id)}`,
                          ),
                        )
                      }
                    >
                      Remove {g.group_id}
                    </Button>
                  </li>
                ))}
              </ul>
            )}
            <div className={styles.actions}>
              <Field
                label={`Group id for ${o.slug}`}
                value={groups[o.id]?.group ?? ""}
                onChange={(e) =>
                  setGroups({
                    ...groups,
                    [o.id]: { group: e.target.value, priority: groups[o.id]?.priority ?? "100" },
                  })
                }
              />
              <Field
                label={`Priority for ${o.slug}`}
                inputMode="numeric"
                value={groups[o.id]?.priority ?? "100"}
                onChange={(e) =>
                  setGroups({
                    ...groups,
                    [o.id]: { group: groups[o.id]?.group ?? "", priority: e.target.value },
                  })
                }
              />
              <Button
                variant="secondary"
                disabled={once.busy || (groups[o.id]?.group ?? "").trim() === ""}
                onClick={() =>
                  act("Group mapped.", () =>
                    apiSend(
                      "PUT",
                      `/v1/platform/orgs/${o.id}/entra-groups/${encodeURIComponent((groups[o.id]?.group ?? "").trim())}`,
                      {
                        priority: Number(groups[o.id]?.priority ?? "100"),
                      },
                    ),
                  )
                }
              >
                Map group to {o.slug}
              </Button>
            </div>
            <h3>GitHub installations</h3>
            {o.installations.length === 0 ? (
              <p className={styles.muted}>No installation.</p>
            ) : (
              <ul className={styles.list}>
                {o.installations.map((i) => (
                  <li key={i.id}>
                    {i.account_login} ({i.provider}){" "}
                    <label htmlFor={`move-${i.id}`}>Move {i.account_login} to</label>
                    <select
                      id={`move-${i.id}`}
                      className={styles.select}
                      value={o.id}
                      onChange={(e) =>
                        act("Move queued.", () =>
                          apiSend("PUT", `/v1/platform/installations/${i.id}`, { org_id: e.target.value }),
                        )
                      }
                    >
                      {orgs.map((t) => (
                        <option key={t.id} value={t.id}>
                          {t.name}
                        </option>
                      ))}
                    </select>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ))
      )}

      <section>
        <h2>Create an org</h2>
        <form onSubmit={create} className={styles.form}>
          <Field label="Name" value={name} onChange={(e) => setName(e.target.value)} autoComplete="off" />
          <Field
            label="Slug"
            hint="Lowercase letters, digits and dashes. Left empty, it is made from the name."
            value={slug}
            onChange={(e) => setSlug(e.target.value)}
            autoComplete="off"
          />
          <div className={styles.actions}>
            <Button type="submit" disabled={once.busy}>
              Create org
            </Button>
          </div>
        </form>
      </section>
    </div>
  );
}

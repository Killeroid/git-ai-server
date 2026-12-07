"use client";

import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { Table } from "@/components/Table";
import { ApiError, apiGet, apiSend } from "@/lib/api";
import { browserNowMs } from "@/lib/clock";
import { isOrgAdmin, useSession } from "@/lib/session";
import type { ApiKeyCreated, ApiKeyListItem } from "@/lib/types";
import styles from "./api-keys.module.css";
import { KeyDialog } from "./KeyDialog";

// The scopes of an API key (09 section 10 B2, with admin:settings from G37), in the order of that row.
const SCOPES = [
  "notes:read",
  "notes:write",
  "notes:reconcile",
  "metrics:write",
  "logs:write",
  "cas:write",
  "analyze:read",
  "deployments:write",
  "admin:replay",
  "notes:migrate",
  "admin:settings",
] as const;

type OrgKeyType = "service" | "ci";

const failure = (e: unknown): string =>
  e instanceof ApiError ? e.message : "Something went wrong. Reload the page and try again.";

const day = (iso: string | null): string => (iso === null ? "None" : iso.slice(0, 10));

/** Whole days from 1 to 365, or null (the personal and org key rule of T12). */
function parseDays(text: string): number | null {
  const n = Number(text);
  return Number.isInteger(n) && n >= 1 && n <= 365 ? n : null;
}

function statusOf(key: ApiKeyListItem, nowMs: number): "Revoked" | "Expired" | "Active" {
  if (key.revoked_at !== null) {
    return "Revoked";
  }
  return key.expires_at !== null && Date.parse(key.expires_at) <= nowMs ? "Expired" : "Active";
}

/** One create request at a time: a double click must not create two keys (review note T13-R7). */
function useOnce(): { busy: boolean; start: () => boolean; done: () => void } {
  const [busy, setBusy] = useState(false);
  const inFlight = useRef(false);
  return {
    busy,
    start: () => {
      if (inFlight.current) {
        return false;
      }
      inFlight.current = true;
      setBusy(true);
      return true;
    },
    done: () => {
      inFlight.current = false;
      setBusy(false);
    },
  };
}

function PersonalKeyForm({
  onCreated,
  onError,
}: {
  onCreated: (key: ApiKeyCreated) => void;
  onError: (m: string) => void;
}) {
  const [name, setName] = useState("");
  const [days, setDays] = useState("90");
  const once = useOnce();

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    const expires_in_days = parseDays(days);
    if (expires_in_days === null) {
      onError("Expiry must be a whole number of days from 1 to 365.");
      return;
    }
    if (!once.start()) {
      return;
    }
    void apiSend<ApiKeyCreated>("POST", "/v1/api-keys", {
      name: name.trim(),
      principal_type: "personal",
      expires_in_days,
    })
      .then(
        (created) => {
          setName("");
          onCreated(created);
        },
        (err: unknown) => {
          onError(failure(err));
        },
      )
      .finally(once.done);
  };

  return (
    <form onSubmit={submit}>
      <h2>Create personal key</h2>
      <p>A personal key reads your own data (scope analyze:read) and stops working when you leave.</p>
      <Field
        label="Key name"
        required
        maxLength={100}
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <Field
        label="Expires in days"
        type="number"
        min={1}
        max={365}
        required
        value={days}
        onChange={(e) => setDays(e.target.value)}
      />
      <Button type="submit" disabled={once.busy}>
        Create personal key
      </Button>
    </form>
  );
}

function OrgKeyForm({
  onCreated,
  onError,
}: {
  onCreated: (key: ApiKeyCreated) => void;
  onError: (m: string) => void;
}) {
  const [name, setName] = useState("");
  const [type, setType] = useState<OrgKeyType>("service");
  const [days, setDays] = useState("");
  const [chosen, setChosen] = useState<ReadonlySet<string>>(new Set());
  const once = useOnce();

  const toggle = (scope: string, on: boolean) => {
    const next = new Set(chosen);
    if (on) {
      next.add(scope);
    } else {
      next.delete(scope);
    }
    setChosen(next);
  };

  const pickType = (value: string) => {
    if (value === "service" || value === "ci") {
      setType(value);
      if (value === "ci") {
        toggle("notes:migrate", false); // only service keys may carry notes:migrate
      }
    }
  };

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    const scopes = SCOPES.filter((s) => chosen.has(s));
    if (scopes.length === 0) {
      onError("Choose at least one scope.");
      return;
    }
    const expires_in_days = days.trim() === "" ? null : parseDays(days);
    if (days.trim() !== "" && expires_in_days === null) {
      onError("Expiry must be a whole number of days from 1 to 365, or empty for no expiry.");
      return;
    }
    if (!once.start()) {
      return;
    }
    void apiSend<ApiKeyCreated>("POST", "/v1/api-keys", {
      name: name.trim(),
      principal_type: type,
      scopes,
      ...(expires_in_days === null ? {} : { expires_in_days }),
    })
      .then(
        (created) => {
          setName("");
          setChosen(new Set());
          onCreated(created);
        },
        (err: unknown) => {
          onError(failure(err));
        },
      )
      .finally(once.done);
  };

  return (
    <form onSubmit={submit}>
      <h2>Create org key</h2>
      <p>An org key belongs to this organization, not to you, and keeps working after you leave.</p>
      <Field
        label="Key name"
        required
        maxLength={100}
        value={name}
        onChange={(e) => setName(e.target.value)}
      />
      <div className={styles.select}>
        <label htmlFor="org-key-type">Type</label>
        <select id="org-key-type" value={type} onChange={(e) => pickType(e.target.value)}>
          <option value="service">service</option>
          <option value="ci">ci</option>
        </select>
      </div>
      <Field
        label="Expires in days"
        type="number"
        min={1}
        max={365}
        hint="Leave empty for no expiry"
        value={days}
        onChange={(e) => setDays(e.target.value)}
      />
      <fieldset className={styles.scopes}>
        <legend>Scopes</legend>
        {SCOPES.map((scope) => (
          <label key={scope} className={styles.scope}>
            <input
              type="checkbox"
              checked={chosen.has(scope)}
              disabled={scope === "notes:migrate" && type === "ci"}
              onChange={(e) => toggle(scope, e.target.checked)}
            />
            {scope}
          </label>
        ))}
      </fieldset>
      <Button type="submit" disabled={once.busy}>
        Create org key
      </Button>
    </form>
  );
}

export function ApiKeys() {
  const { session } = useSession();
  const admin = session !== null && isOrgAdmin(session);
  const [all, setAll] = useState(false);
  const [keys, setKeys] = useState<ApiKeyListItem[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [created, setCreated] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const showAll = all && admin;
  const load = useCallback(async () => {
    try {
      setKeys(await apiGet<ApiKeyListItem[]>(showAll ? "/v1/api-keys?all=true" : "/v1/api-keys"));
    } catch (e) {
      setError(failure(e));
    }
  }, [showAll]);

  useEffect(() => {
    void load();
  }, [load]);

  const onCreated = (key: ApiKeyCreated) => {
    setError(null);
    setNotice(null);
    setCreated(key.key);
    void load();
  };

  const revoke = (id: string) => {
    apiSend<undefined>("DELETE", `/v1/api-keys/${encodeURIComponent(id)}`).then(
      () => {
        setConfirming(null);
        setError(null);
        setNotice("Key revoked");
        void load();
      },
      (e: unknown) => {
        setError(failure(e));
      },
    );
  };

  const nowMs = browserNowMs();
  return (
    <section>
      <h1>API keys</h1>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {notice === null ? null : <p role="status">{notice}</p>}
      {admin ? (
        <label className={styles.toggle}>
          <input type="checkbox" checked={all} onChange={(e) => setAll(e.target.checked)} />
          All keys
        </label>
      ) : null}
      {keys === null ? (
        <p aria-busy="true">Loading keys…</p>
      ) : keys.length === 0 ? (
        <p>No keys yet.</p>
      ) : (
        <Table
          caption="API keys"
          head={["Name", "Key", "Type", "Scopes", "Created", "Expires", "Last used", "Status", "Actions"]}
        >
          {keys.map((k) => {
            const status = statusOf(k, nowMs);
            return (
              <tr key={k.id}>
                <td>{k.name}</td>
                <td>
                  <code>{`gai_${k.key_prefix}…`}</code>
                </td>
                <td>{k.principal_type}</td>
                <td>{k.scopes.join(", ")}</td>
                <td>{day(k.created_at)}</td>
                <td>{day(k.expires_at)}</td>
                <td>{k.last_used_at === null ? "Never" : day(k.last_used_at)}</td>
                <td>
                  {status}
                  {k.created_by_active === false ? <span className={styles.badge}>creator left</span> : null}
                </td>
                <td>
                  {status !== "Active" ? null : confirming === k.id ? (
                    <div className={styles.confirm}>
                      <p>Revoke this key? Anything that uses it stops working.</p>
                      <div className={styles.actions}>
                        <Button variant="danger" onClick={() => revoke(k.id)}>
                          Yes, revoke key
                        </Button>
                        <Button variant="secondary" onClick={() => setConfirming(null)}>
                          Cancel
                        </Button>
                      </div>
                    </div>
                  ) : (
                    <Button
                      variant="secondary"
                      onClick={() => {
                        setNotice(null);
                        setConfirming(k.id);
                      }}
                    >
                      Revoke key
                    </Button>
                  )}
                </td>
              </tr>
            );
          })}
        </Table>
      )}
      <PersonalKeyForm onCreated={onCreated} onError={setError} />
      {admin ? <OrgKeyForm onCreated={onCreated} onError={setError} /> : null}
      {created === null ? null : (
        <KeyDialog
          keyValue={created}
          onClose={() => {
            setCreated(null);
          }}
        />
      )}
    </section>
  );
}

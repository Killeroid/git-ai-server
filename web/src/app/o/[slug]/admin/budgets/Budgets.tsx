"use client";

import { PersonAccessNotice } from "@/components/PersonAccessNotice";
import { useCallback, useEffect, useRef, useState, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { PersonSearch, type Person } from "@/components/admin/common";
import { Table } from "@/components/Table";
import { ApiError, apiGet, apiSend } from "@/lib/api";
import styles from "./budgets.module.css";

// The wire shapes of 09 section 10 G40 item 4 (docs/tasks/T50-cost-accounting.md, "Interfaces you provide").
type ScopeKind = "org" | "team" | "person";
type Budget = {
  id: string;
  scope_kind: ScopeKind;
  scope_id: string | null;
  name: string;
  monthly_usd: number;
  alert_percents: number[];
};
type StatusRow = {
  scope_kind: ScopeKind;
  scope_id: string | null;
  name: string;
  budget_usd: number;
  spent_usd: number;
  ratio: number;
  by_model: { model: string; spent_usd: number }[];
};
type Status = { month: string; rows: StatusRow[] };
type TeamOption = { id: string; name: string };

const failure = (e: unknown): string =>
  e instanceof ApiError ? e.message : "Something went wrong. Reload the page and try again.";

const usd = (n: number): string => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const percent = (ratio: number): string => `${(ratio * 100).toFixed(1)}%`;
const KINDS: Record<ScopeKind, string> = { org: "Organisation", team: "Team", person: "Person" };

function toKind(value: string): ScopeKind {
  return value === "org" ? "org" : value === "person" ? "person" : "team";
}

/** "80, 100" to [80, 100]; null when a part is not a whole number from 1 to 1000. */
function parsePercents(text: string): number[] | null {
  const parts = text
    .split(",")
    .map((p) => p.trim())
    .filter((p) => p !== "");
  const numbers = parts.map(Number);
  if (parts.length === 0 || numbers.some((n) => !Number.isInteger(n) || n < 1 || n > 1000)) {
    return null;
  }
  return numbers;
}

export function Budgets() {
  const [budgets, setBudgets] = useState<Budget[]>([]);
  const [status, setStatus] = useState<Status | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [kind, setKind] = useState<ScopeKind>("team");
  const [scopeId, setScopeId] = useState("");
  const [teams, setTeams] = useState<TeamOption[]>([]);
  const [person, setPerson] = useState<Person | null>(null);
  const [amount, setAmount] = useState("");
  const [percents, setPercents] = useState("80, 100");
  const [confirming, setConfirming] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const busy = useRef(false);

  const load = useCallback(async () => {
    try {
      const [list, now] = await Promise.all([
        apiGet<{ budgets: Budget[] }>("/v1/admin/budgets"),
        apiGet<Status>("/v1/budgets/status"),
      ]);
      setBudgets(list.budgets);
      setStatus(now);
    } catch (e) {
      setError(failure(e));
    }
  }, []);

  useEffect(() => {
    void load();
    apiGet<{ items: { team_id: string; name: string }[] }>("/v1/admin/teams").then(
      (r) => setTeams(r.items.map((t) => ({ id: t.team_id, name: t.name }))),
      (e: unknown) => setError(failure(e)),
    );
  }, [load]);

  /** One request at a time: a double click must not send two. */
  const once = (job: () => Promise<void>): void => {
    if (busy.current) {
      return;
    }
    busy.current = true;
    void job().finally(() => {
      busy.current = false;
    });
  };

  const submit = (e: SyntheticEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    const monthly_usd = Number(amount);
    const alert_percents = parsePercents(percents);
    if (
      !Number.isFinite(monthly_usd) ||
      monthly_usd <= 0 ||
      Math.abs(monthly_usd * 100 - Math.round(monthly_usd * 100)) > 1e-6
    ) {
      setError("The monthly budget must be more than zero, with at most two decimals.");
      return;
    }
    if (alert_percents === null) {
      setError("Alert thresholds are whole percentages from 1 to 1000, separated by commas.");
      return;
    }
    const target = kind === "team" ? scopeId : (person?.person_id ?? "");
    if (kind !== "org" && target === "") {
      setError(kind === "team" ? "Choose a team." : "Find and choose a person.");
      return;
    }
    once(async () => {
      try {
        await apiSend("PUT", "/v1/admin/budgets", {
          scope_kind: kind,
          ...(kind === "org" ? {} : { scope_id: target }),
          monthly_usd,
          alert_percents,
        });
        setNotice("Budget saved.");
        setAmount("");
        await load();
      } catch (err) {
        setError(failure(err));
      }
    });
  };

  const edit = (b: Budget) => {
    setKind(b.scope_kind);
    setScopeId(b.scope_id ?? "");
    setPerson(
      b.scope_kind === "person" && b.scope_id !== null
        ? { person_id: b.scope_id, display_name: b.name, email: "" }
        : null,
    );
    setAmount(String(b.monthly_usd));
    setPercents(b.alert_percents.join(", "));
    setNotice(null);
  };

  const remove = (id: string) => {
    once(async () => {
      try {
        await apiSend("DELETE", `/v1/admin/budgets/${id}`);
        setConfirming(null);
        setNotice("Budget removed.");
        await load();
      } catch (err) {
        setError(failure(err));
      }
    });
  };

  return (
    <div>
      <h1>Budgets</h1>
      <PersonAccessNotice />
      <p>
        Monthly budgets are checked against API-equivalent cost (what the usage would cost at list prices),
        not actual spend. Admins are emailed when a threshold is first crossed in a month; so are a
        team&apos;s managers for a team budget and the person for their own.
      </p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {notice === null ? null : <p role="status">{notice}</p>}

      <section>
        <h2>Set a budget</h2>
        <form onSubmit={submit} className={styles.form}>
          <label htmlFor="budget-kind">Applies to</label>
          <select
            id="budget-kind"
            className={styles.select}
            value={kind}
            onChange={(e) => setKind(toKind(e.target.value))}
          >
            <option value="org">{KINDS.org}</option>
            <option value="team">{KINDS.team}</option>
            <option value="person">{KINDS.person}</option>
          </select>
          {kind === "team" ? (
            <>
              <label htmlFor="budget-team">Team</label>
              <select
                id="budget-team"
                className={styles.select}
                value={scopeId}
                onChange={(e) => setScopeId(e.target.value)}
              >
                <option value="">Choose a team</option>
                {teams.map((t) => (
                  <option key={t.id} value={t.id}>
                    {t.name}
                  </option>
                ))}
              </select>
            </>
          ) : null}
          {kind === "person" ? <PersonSearch picked={person} onPick={setPerson} onError={setError} /> : null}
          <Field
            label="Monthly budget (USD, API-equivalent)"
            inputMode="decimal"
            value={amount}
            onChange={(e) => setAmount(e.target.value)}
            autoComplete="off"
          />
          <Field
            label="Alert at (percent of the budget)"
            hint="Comma separated, for example 80, 100."
            value={percents}
            onChange={(e) => setPercents(e.target.value)}
            autoComplete="off"
          />
          <div className={styles.actions}>
            <Button type="submit">Save budget</Button>
          </div>
        </form>
      </section>

      <section>
        <h2>Budgets</h2>
        {budgets.length === 0 ? (
          <p>No budgets yet.</p>
        ) : (
          <Table caption="Monthly budgets" head={["Applies to", "Name", "Monthly budget", "Alerts at", ""]}>
            {budgets.map((b) => (
              <tr key={b.id}>
                <td>{KINDS[b.scope_kind]}</td>
                <td>{b.name}</td>
                <td>{usd(b.monthly_usd)}</td>
                <td>{b.alert_percents.map((p) => `${String(p)}%`).join(", ")}</td>
                <td>
                  {confirming === b.id ? (
                    <span className={styles.actions}>
                      <span>Remove the budget for {b.name}?</span>
                      <Button variant="danger" onClick={() => remove(b.id)}>
                        Confirm
                      </Button>
                      <Button variant="secondary" onClick={() => setConfirming(null)}>
                        Cancel
                      </Button>
                    </span>
                  ) : (
                    <span className={styles.actions}>
                      <Button variant="secondary" onClick={() => edit(b)}>
                        Edit
                      </Button>
                      <Button variant="secondary" onClick={() => setConfirming(b.id)}>
                        Delete
                      </Button>
                    </span>
                  )}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </section>

      <section>
        <h2>This month{status === null ? "" : ` (${status.month})`}</h2>
        {status === null || status.rows.length === 0 ? (
          <p>Nothing to show yet.</p>
        ) : (
          <Table
            caption="API-equivalent cost against budget"
            head={["Applies to", "Name", "Spent", "Budget", "Used"]}
          >
            {status.rows.map((r) => (
              <tr key={`${r.scope_kind}:${r.scope_id ?? "org"}`}>
                <td>{KINDS[r.scope_kind]}</td>
                <td>{r.name}</td>
                <td>{usd(r.spent_usd)}</td>
                <td>{usd(r.budget_usd)}</td>
                <td className={r.ratio >= 1 ? styles.over : r.ratio >= 0.8 ? styles.near : undefined}>
                  {percent(r.ratio)}
                </td>
              </tr>
            ))}
          </Table>
        )}
      </section>
    </div>
  );
}

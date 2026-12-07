"use client";

import { useCallback, useEffect, useState, type SyntheticEvent } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { Table } from "@/components/Table";
import { apiGet, apiSend } from "@/lib/api";
import styles from "./admin.module.css";
import { failure, useOnce } from "./common";

// ADM-003, D43: agent and bot identities. A row of a deployment-wide scope can only be disabled for this org.
type MatchKind = "author_email" | "committer_email" | "login" | "trailer";
type Identity = {
  id: string;
  match_kind: MatchKind;
  pattern: string;
  agent: string;
  source: "upstream" | "github" | "manual";
  enabled: boolean;
  scope: "deployment" | "org";
};

const KINDS: Record<MatchKind, string> = {
  author_email: "Author email",
  committer_email: "Committer email",
  login: "GitHub login",
  trailer: "Commit trailer",
};

const KIND_ORDER: MatchKind[] = ["author_email", "committer_email", "login", "trailer"];

function toKind(value: string): MatchKind {
  return value === "committer_email" || value === "login" || value === "trailer" ? value : "author_email";
}

export function Agents() {
  const [items, setItems] = useState<Identity[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [kind, setKind] = useState<MatchKind>("login");
  const [pattern, setPattern] = useState("");
  const [agent, setAgent] = useState("");
  const once = useOnce();

  const load = useCallback(async () => {
    try {
      setItems((await apiGet<{ items: Identity[] }>("/v1/admin/agent-identities")).items);
    } catch (e) {
      setError(failure(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const add = (e: SyntheticEvent) => {
    e.preventDefault();
    setError(null);
    setNotice(null);
    if (pattern.trim() === "" || agent.trim() === "") {
      setError("Enter a pattern and an agent name.");
      return;
    }
    once.run(async () => {
      try {
        await apiSend("POST", "/v1/admin/agent-identities", {
          match_kind: kind,
          pattern: pattern.trim(),
          agent: agent.trim(),
        });
        setPattern("");
        setAgent("");
        setNotice("Identity added.");
        await load();
      } catch (err) {
        setError(failure(err));
      }
    });
  };

  const remove = (i: Identity) => {
    setError(null);
    setNotice(null);
    once.run(async () => {
      try {
        const r = await apiSend<{ result: "deleted" | "disabled" }>(
          "DELETE",
          `/v1/admin/agent-identities/${i.id}`,
        );
        setNotice(r.result === "disabled" ? "Identity disabled for this organisation." : "Identity removed.");
        await load();
      } catch (err) {
        setError(failure(err));
      }
    });
  };

  return (
    <div>
      <h1>Agents and bots</h1>
      <p>
        A commit made by one of these identities is counted as <strong>bot</strong> work (an AI agent without
        a note), or, when the agent is <code>automation</code> (Dependabot, Renovate, GitHub Actions), as
        automation, which is left out of the AI share and of coverage. Automation identities match the
        commit&apos;s author or its committer, so a human commit whose committer is{" "}
        <code>github-actions[bot]</code> is counted as automation. Patterns are case-insensitive exact
        matches, or suffix matches when they start with <code>*</code>.
      </p>
      <p className={styles.muted}>
        Disabling an identity never changes commits already classified. Rows with deployment scope are managed
        by platform administrators; here they can only be disabled for this organisation, and not re-enabled.
        To override one, add an organisation row with the same pattern.
      </p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {notice === null ? null : <p role="status">{notice}</p>}

      {items === null ? (
        <p aria-busy="true">Loading…</p>
      ) : (
        <Table
          caption="Agent identities"
          head={["Agent", "Matches", "Pattern", "Source", "Scope", "Status", ""]}
        >
          {items.map((i) => (
            <tr key={i.id}>
              <td>{i.agent}</td>
              <td>{KINDS[i.match_kind]}</td>
              <td className={styles.mono}>{i.pattern}</td>
              <td>{i.source}</td>
              <td>{i.scope === "deployment" ? "Deployment" : "This organisation"}</td>
              <td>{i.enabled ? "Enabled" : "Disabled"}</td>
              <td>
                {i.enabled ? (
                  <Button variant="secondary" disabled={once.busy} onClick={() => remove(i)}>
                    {i.scope === "deployment" ? `Disable ${i.pattern}` : `Remove ${i.pattern}`}
                  </Button>
                ) : null}
              </td>
            </tr>
          ))}
        </Table>
      )}

      <section>
        <h2>Add an identity</h2>
        <form onSubmit={add} className={styles.form}>
          <label htmlFor="agent-kind">Match on</label>
          <select
            id="agent-kind"
            className={styles.select}
            value={kind}
            onChange={(e) => setKind(toKind(e.target.value))}
          >
            {KIND_ORDER.map((k) => (
              <option key={k} value={k}>
                {KINDS[k]}
              </option>
            ))}
          </select>
          <Field
            label="Pattern"
            hint="For example my-bot[bot] or *+copilot@users.noreply.github.com"
            value={pattern}
            onChange={(e) => setPattern(e.target.value)}
            autoComplete="off"
          />
          <Field
            label="Agent"
            hint="The agent's name. Use automation for tools that do not write code with AI."
            value={agent}
            onChange={(e) => setAgent(e.target.value)}
            autoComplete="off"
          />
          <div className={styles.actions}>
            <Button type="submit" disabled={once.busy}>
              Add identity
            </Button>
          </div>
        </form>
      </section>
    </div>
  );
}

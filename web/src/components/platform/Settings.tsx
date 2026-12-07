"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Table } from "@/components/Table";
import { failure, useOnce } from "@/components/admin/common";
import { apiGet, apiSend } from "@/lib/api";
import styles from "../admin/admin.module.css";

// ORG-011: deployment-wide values of the org settings. A locked key ignores every org's own value; unlocking makes the
// org values effective again (nothing is deleted). The value is JSON, validated by the api with the org-settings validator.
type Row = {
  key: string;
  value: unknown;
  source: "deployment" | "builtin";
  locked: boolean;
  overridden_by_orgs: number;
};

export function Settings() {
  const [rows, setRows] = useState<Row[] | null>(null);
  const [drafts, setDrafts] = useState<Record<string, { value: string; locked: boolean }>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const once = useOnce();

  const load = useCallback(async () => {
    try {
      const items = (await apiGet<{ items: Row[] }>("/v1/platform/settings")).items;
      setRows(items);
      setDrafts(
        Object.fromEntries(items.map((r) => [r.key, { value: JSON.stringify(r.value), locked: r.locked }])),
      );
    } catch (e) {
      setError(failure(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const save = (key: string) => {
    setError(null);
    setNotice(null);
    const draft = drafts[key];
    if (draft === undefined) {
      return;
    }
    let value: unknown;
    try {
      value = JSON.parse(draft.value);
    } catch {
      setError(`${key}: the value is not valid JSON.`);
      return;
    }
    once.run(async () => {
      try {
        await apiSend("PUT", `/v1/platform/settings/${encodeURIComponent(key)}`, {
          value,
          locked: draft.locked,
        });
        setNotice(`${key} saved.`);
        await load();
      } catch (e) {
        setError(failure(e));
      }
    });
  };

  return (
    <div>
      <h1>Platform settings</h1>
      <p>
        These are the deployment defaults. An org keeps its own value unless the key is locked here. Lists (
        <code>prompt_exclusion_patterns</code>) combine: the deployment list plus the org&apos;s additions
        minus its removals.
      </p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {notice === null ? null : <p role="status">{notice}</p>}
      {rows === null ? (
        <p aria-busy="true">Loading…</p>
      ) : (
        <Table
          caption="Deployment settings"
          head={["Key", "Value (JSON)", "Source", "Locked", "Orgs with their own value", ""]}
        >
          {rows.map((r) => (
            <tr key={r.key}>
              <td className={styles.mono}>{r.key}</td>
              <td>
                <input
                  aria-label={`Value of ${r.key}`}
                  className={styles.select}
                  value={drafts[r.key]?.value ?? ""}
                  onChange={(e) =>
                    setDrafts({
                      ...drafts,
                      [r.key]: { value: e.target.value, locked: drafts[r.key]?.locked ?? false },
                    })
                  }
                />
              </td>
              <td>{r.source === "deployment" ? "Deployment" : "Built in"}</td>
              <td>
                <input
                  type="checkbox"
                  aria-label={`Lock ${r.key}`}
                  checked={drafts[r.key]?.locked ?? false}
                  onChange={(e) =>
                    setDrafts({
                      ...drafts,
                      [r.key]: { value: drafts[r.key]?.value ?? "", locked: e.target.checked },
                    })
                  }
                />
              </td>
              <td>{r.overridden_by_orgs}</td>
              <td>
                <Button variant="secondary" disabled={once.busy} onClick={() => save(r.key)}>
                  Save {r.key}
                </Button>
              </td>
            </tr>
          ))}
        </Table>
      )}
    </div>
  );
}

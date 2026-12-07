"use client";

import { useId } from "react";
import type { SessionInfo } from "@/lib/types";
import styles from "./OrgSwitcher.module.css";

/**
 * Lists the orgs of `GET /v1/session`. Choosing one is a full page load of `/o/{slug}`, so the session is read again
 * for that org (T12-R7: the org header is only ever sent for an org taken from this list).
 */
export function OrgSwitcher({ orgs, current }: { orgs: SessionInfo["orgs"]; current: string }) {
  const id = useId();
  return (
    <div className={styles.switcher}>
      <label htmlFor={id}>Organization</label>
      <select
        id={id}
        value={current}
        onChange={(e) => {
          globalThis.location.assign(`/o/${encodeURIComponent(e.target.value)}`);
        }}
      >
        {orgs.map((o) => (
          <option key={o.id} value={o.slug}>
            {o.name}
          </option>
        ))}
      </select>
    </div>
  );
}

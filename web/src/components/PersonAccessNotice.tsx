"use client";

import { useEffect, useState } from "react";
import { Button } from "@/components/Button";
import { apiGet, requestPersonAccess } from "@/lib/api";
import styles from "./PersonAccessDialog.module.css";

type Windows = { required: boolean; items: { person_ids: string[] | null }[] };

/**
 * PRV2: for an org admin or a platform superuser or analyst whose org requires a reason and who has no all-people access
 * window open, says plainly that person-level data (authors, costs, person rows) on this page is hidden, with a button
 * that opens the reason dialog. Everyone else (the route answers 403) sees nothing.
 */
export function PersonAccessNotice() {
  const [hidden, setHidden] = useState(false);

  useEffect(() => {
    apiGet<Windows>("/v1/admin/person-access").then(
      (w) => setHidden(w.required && !w.items.some((i) => i.person_ids === null)),
      () => setHidden(false),
    );
  }, []);

  if (!hidden) {
    return null;
  }
  return (
    <div role="status" className={styles.notice}>
      <p>
        Some person-level data on this page is hidden because no access window is open. State a reason to open
        one; it is recorded in the audit log.
      </p>
      <Button
        variant="secondary"
        onClick={() => {
          void requestPersonAccess().then((ok) => {
            if (ok) {
              globalThis.location.reload();
            }
          });
        }}
      >
        Open an access window
      </Button>
    </div>
  );
}

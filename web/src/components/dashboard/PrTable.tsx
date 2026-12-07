"use client";

import Link from "next/link";
import type { PrListItem } from "@/lib/metrics";
import { DataTable } from "./DataTable";
import { formatValue } from "./MetricTile";
import styles from "./dashboard.module.css";

export type PrExtra = { merge_method: string | null; band: string | null };

const UNKNOWN = "Not available";

/**
 * PR rows with a link to each PR, the AI share with its band, and the API-equivalent cost and tokens (M35). Cost, tokens,
 * agents and models are null for another person's PR (T36F1): the cell says "Not available", never zero. The list route
 * carries no coverage (M03) per PR, so the Coverage column says so; the PR page shows it.
 */
export function PrTable({
  slug,
  items,
  extra,
  extraFailed = false,
  repoNames,
  caption,
  filename,
}: {
  slug: string;
  items: PrListItem[];
  extra: ReadonlyMap<string, PrExtra>;
  /** The Cube lookup of merge method and band failed: said above the table. */
  extraFailed?: boolean;
  /** Present on the cross-repo list: adds the repository column. */
  repoNames?: ReadonlyMap<string, string>;
  caption: string;
  filename: string;
}) {
  return (
    <>
      {extraFailed ? (
        <p role="alert" className={styles.note}>
          Merge method and AI band could not be loaded.
        </p>
      ) : null}
      <DataTable
        caption={caption}
        filename={filename}
        rows={items}
        rowKey={(r) => r.pr_id}
        columns={[
          { header: "PR", value: (r) => r.number, render: (r) => `#${String(r.number)}` },
          {
            header: "Title",
            value: (r) => r.title,
            render: (r) => <Link href={`/o/${slug}/prs/${r.pr_id}`}>{r.title}</Link>,
          },
          ...(repoNames === undefined
            ? []
            : [{ header: "Repository", value: (r: PrListItem) => repoNames.get(r.repo_id) ?? "" }]),
          { header: "State", value: (r) => r.state },
          { header: "Merge method", value: (r) => extra.get(r.pr_id)?.merge_method ?? null },
          {
            header: "% AI (M01)",
            value: (r) => r.ai_share_landed,
            render: (r) => {
              const band = extra.get(r.pr_id)?.band ?? null;
              return r.ai_share_landed === null
                ? "No data"
                : `${formatValue(r.ai_share_landed, "percent")}${band === null ? "" : ` (${band})`}`;
            },
          },
          {
            header: "Coverage (M03)",
            value: () => null,
            render: () => "Not available in the list; open the PR",
          },
          {
            header: "API-equivalent cost (M35)",
            value: (r) => r.cost_usd,
            render: (r) => (r.cost_usd === null ? UNKNOWN : formatValue(r.cost_usd, "currency")),
          },
          {
            header: "Tokens (M35)",
            value: (r) => r.tokens,
            render: (r) => (r.tokens === null ? UNKNOWN : formatValue(r.tokens, "number")),
          },
        ]}
      />
    </>
  );
}

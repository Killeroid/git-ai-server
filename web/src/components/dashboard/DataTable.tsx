"use client";

import { useState, type ReactNode } from "react";
import styles from "./dashboard.module.css";

export type Column<R> = {
  header: string;
  /** The value the column sorts and exports by; null sorts last and exports as an empty cell. */
  value: (row: R) => string | number | null;
  /** What the cell shows; the value's text when omitted. */
  render?: (row: R) => ReactNode;
};

/** One CSV cell: quoted, and a leading formula character is neutralised (spreadsheet injection). */
export function csvCell(v: string | number | null): string {
  const text = v === null ? "" : String(v);
  const safe = typeof v === "string" && /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

export function toCsv<R>(columns: Column<R>[], rows: R[]): string {
  const head = columns.map((c) => csvCell(c.header)).join(",");
  return [head, ...rows.map((r) => columns.map((c) => csvCell(c.value(r))).join(","))].join("\r\n");
}

function download(filename: string, text: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.append(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/** A sortable table with a "Download CSV" action (DSH-031). The CSV holds what the table holds, in the sorted order. */
export function DataTable<R>({
  caption,
  columns,
  rows,
  rowKey,
  filename,
  empty = "No data for this period",
}: {
  caption: string;
  columns: Column<R>[];
  rows: R[];
  rowKey: (row: R) => string;
  filename: string;
  empty?: string;
}) {
  const [sort, setSort] = useState<{ col: number; dir: 1 | -1 } | null>(null);
  const sorted = [...rows];
  const col = sort === null ? undefined : columns[sort.col];
  if (sort !== null && col !== undefined) {
    sorted.sort((a, b) => {
      const x = col.value(a);
      const y = col.value(b);
      if (x === y) {
        return 0;
      }
      if (x === null) {
        return 1;
      }
      if (y === null) {
        return -1;
      }
      return (
        (typeof x === "number" && typeof y === "number" ? x - y : String(x).localeCompare(String(y))) *
        sort.dir
      );
    });
  }
  return (
    <div className={styles.section}>
      <div className={styles.tableTools}>
        <strong>{caption}</strong>
        <button
          type="button"
          disabled={rows.length === 0}
          onClick={() => {
            download(filename, toCsv(columns, sorted));
          }}
        >
          Download CSV
        </button>
      </div>
      {rows.length === 0 ? (
        <p className={styles.note}>{empty}</p>
      ) : (
        <div className={styles.tableWrap}>
          <table className={styles.table}>
            <caption className={styles.srOnly}>{caption}</caption>
            <thead>
              <tr>
                {columns.map((c, i) => (
                  <th
                    key={c.header}
                    scope="col"
                    aria-sort={sort?.col === i ? (sort.dir === 1 ? "ascending" : "descending") : "none"}
                  >
                    <button
                      type="button"
                      className={styles.sortButton}
                      onClick={() => {
                        setSort({ col: i, dir: sort?.col === i && sort.dir === 1 ? -1 : 1 });
                      }}
                    >
                      {c.header}
                      {sort?.col === i ? (sort.dir === 1 ? " (ascending)" : " (descending)") : ""}
                    </button>
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {sorted.map((r) => (
                <tr key={rowKey(r)}>
                  {columns.map((c) => (
                    <td key={c.header}>{c.render === undefined ? (c.value(r) ?? "") : c.render(r)}</td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

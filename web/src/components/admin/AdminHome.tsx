"use client";

import Link from "next/link";
import { useParams } from "next/navigation";
import { useEffect, useState } from "react";
import { ErrorBanner } from "@/components/ErrorBanner";
import { apiGet } from "@/lib/api";
import styles from "./admin.module.css";
import { failure } from "./common";

// ADM-016: cards linking to each admin section, with the current values of the two settings that matter most.
type Item = { key: string; value: unknown };

const SECTIONS: { path: string; title: string; text: string }[] = [
  {
    path: "settings",
    title: "Settings",
    text: "Privacy, retention, thresholds and the prompt exclusion list.",
  },
  { path: "identity", title: "Identity queue", text: "Link unmatched emails and GitHub logins to people." },
  { path: "agents", title: "Agents and bots", text: "Which authors count as AI agents or as automation." },
  { path: "teams", title: "Teams and roles", text: "Team parents, team managers and person roles." },
  { path: "repos", title: "Repos", text: "Repository aliases and production signals." },
  { path: "otel", title: "OTel sources", text: "Onboard tools that send OpenTelemetry." },
  { path: "audit", title: "Audit log", text: "Who changed what, newest first." },
  {
    path: "coverage",
    title: "Coverage and clients",
    text: "Note coverage and the health of installed clients.",
  },
  { path: "budgets", title: "Budgets", text: "Monthly cost budgets." },
  { path: "erasure", title: "Erasure", text: "Leaver processing and person erasure." },
  { path: "members", title: "Members", text: "Invites, roles and memberships." },
  { path: "join-requests", title: "Join requests", text: "People waiting to join." },
  { path: "sign-in", title: "Sign-in methods", text: "How people sign in to this organisation." },
];

export function AdminHome() {
  const { slug } = useParams<{ slug: string }>();
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    apiGet<{ items: Item[] }>("/v1/admin/settings").then(
      (r) => setItems(r.items),
      (e: unknown) => setError(failure(e)),
    );
  }, []);

  const value = (key: string): string => {
    const v = items?.find((i) => i.key === key)?.value;
    return v === undefined
      ? "…"
      : v === true
        ? "on"
        : v === false
          ? "off"
          : typeof v === "number"
            ? String(v)
            : "?";
  };

  return (
    <div>
      <h1>Admin</h1>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      <p>
        Per-person views for managers: <strong>{value("per_person_views")}</strong>. Minimum team size:{" "}
        <strong>{value("min_team_size")}</strong>.
      </p>
      <div className={styles.cards}>
        {SECTIONS.map((s) => (
          <Link key={s.path} className={styles.card} href={`/o/${slug}/admin/${s.path}`}>
            <strong>{s.title}</strong>
            <span className={styles.muted}>{s.text}</span>
          </Link>
        ))}
      </div>
    </div>
  );
}

"use client";

import { useSearchParams } from "next/navigation";
import { useState, type ReactNode } from "react";
import { apiGet } from "@/lib/api";
import {
  activeAiUsers,
  clipToYear,
  aiShareLanded,
  apiEquivalentCost,
  funnel,
  landedAiLinesByWeek,
  leadTime,
  prCost,
  spend,
  unlandedSpendShare,
  type BudgetStatus,
  type Money,
  type Scope,
} from "@/lib/metrics";
import { useSession } from "@/lib/session";
import { CostLabel } from "./CostLabel";
import { DataTable } from "./DataTable";
import { FunnelChart } from "./FunnelChart";
import { ImpactNote } from "./ImpactNote";
import { MetricTile, formatValue } from "./MetricTile";
import { PersonFilter } from "./PersonFilter";
import { TeamPicker } from "./TeamPicker";
import { TrendChart } from "./TrendChart";
import { RangePicker, Show, useLoad, useRange, useThreshold } from "./useDashboard";
import styles from "./dashboard.module.css";

export type OverviewProps = {
  slug: string;
  mode: "org" | "team" | "repo";
  teamId?: string;
  repoId?: string;
  repoUrl?: string;
  /** Rendered between the filters and the Q1 section (the team page's notices, for example). */
  before?: ReactNode;
};

function Section({ title, question, children }: { title: string; question?: string; children: ReactNode }) {
  return (
    <section className={styles.section} aria-label={title}>
      <h2>{title}</h2>
      {question === undefined ? null : <p className={styles.question}>{question}</p>}
      {children}
    </section>
  );
}

function Q1({ scope, threshold, mode }: { scope: Scope; threshold: number; mode: OverviewProps["mode"] }) {
  const key = JSON.stringify(scope);
  const share = useLoad(() => aiShareLanded(scope), key);
  const trend = useLoad(() => landedAiLinesByWeek(scope), key);
  const users = useLoad(() => (mode === "repo" ? Promise.resolve(null) : activeAiUsers(scope)), key);
  return (
    <Section title="AI share of shipped code" question="How much of our shipped code is AI-written?">
      <Show state={share}>
        {(s) => (
          <div className={styles.tiles}>
            <MetricTile
              label="% AI (landed)"
              value={s.value}
              format="percent"
              metricId="M01"
              coverage={s.coverage}
              threshold={threshold}
            >
              <p className={styles.note} data-testid="pending-count">
                {s.pending} commits waiting for a note (M03)
              </p>
            </MetricTile>
            <MetricTile label="Landed AI lines" value={s.landedAiLines} format="number" metricId="M02" />
            <MetricTile
              label="Agent-authored commit share"
              value={s.agentCommitShare}
              format="percent"
              metricId="M05"
            />
            <Show state={users}>
              {(u) =>
                mode === "repo" ? null : (
                  <MetricTile label="Active AI users" value={u} format="percent" metricId="M40" />
                )
              }
            </Show>
          </div>
        )}
      </Show>
      <Show state={trend}>{(points) => <TrendChart points={points} />}</Show>
      <ImpactNote />
    </Section>
  );
}

function FunnelSection({ scope }: { scope: Scope }) {
  const state = useLoad(() => funnel(scope), JSON.stringify(scope));
  return (
    <Section title="Rejection funnel">
      <Show state={state}>
        {(f) => (
          <>
            <FunnelChart funnel={f} />
            <p className={styles.note}>
              Stages 0, 2 and 3 are shown for the funnel year {f.funnelRange[0]} to {f.funnelRange[1]}.
            </p>
          </>
        )}
      </Show>
    </Section>
  );
}

function moneyTiles(rows: Money[], metricId: "M31" | "M32" | "M33", empty: string, help?: string): ReactNode {
  if (rows.length === 0) {
    return (
      <MetricTile
        label={<CostLabel metricId={metricId} />}
        value={null}
        format="currency"
        metricId={metricId}
        empty={empty}
      />
    );
  }
  return rows.map((m) => (
    <MetricTile
      key={m.currency}
      label={
        <>
          <CostLabel metricId={metricId} /> ({m.currency})
        </>
      }
      value={m.value}
      format="currency"
      currency={m.currency}
      metricId={metricId}
      {...(help === undefined ? {} : { help })}
    />
  ));
}

function CostSection({ scope, mode }: { scope: Scope; mode: OverviewProps["mode"] }) {
  const key = JSON.stringify(scope);
  const person = scope.personId !== undefined;
  // Cost and Sessions have no repo dimension: a repo page would show the org-wide figure under a repo heading
  const api = useLoad(() => (mode === "repo" ? Promise.resolve(null) : apiEquivalentCost(scope)), key);
  const spent = useLoad(() => (person || mode === "repo" ? Promise.resolve(null) : spend(scope)), key);
  const perPr = useLoad(() => (person ? Promise.resolve(null) : prCost(scope)), key);
  const unlanded = useLoad(
    () => (person || mode === "repo" ? Promise.resolve(null) : unlandedSpendShare(scope)),
    key,
  );
  return (
    <Section title="Cost">
      <p className={styles.note}>
        API-equivalent cost is what the usage would cost at API prices. It is not spend, and it is never added
        to seat cost or Foundry spend.
      </p>
      <Show state={spent}>
        {(s) =>
          s === null ? null : (
            <div className={styles.tiles}>
              {s.seatPricesConfigured
                ? moneyTiles(s.seatCost, "M31", "No data for this period")
                : moneyTiles([], "M31", "Seat prices not configured")}
              {mode === "team" ? (
                moneyTiles(
                  s.costPerLandedAiLine,
                  "M33",
                  s.seatPricesConfigured ? "No data for this period" : "Seat prices not configured",
                )
              ) : (
                <MetricTile
                  label={<CostLabel metricId="M33" />}
                  value={null}
                  format="currency"
                  metricId="M33"
                  empty={s.seatPricesConfigured ? "Shown per team" : "Seat prices not configured"}
                  {...(s.seatPricesConfigured
                    ? { help: "Cost per landed AI line is a team-level metric: open a team page." }
                    : {})}
                />
              )}
              {moneyTiles(s.foundry, "M32", "Foundry spend not connected")}
            </div>
          )
        }
      </Show>
      <div className={styles.tiles}>
        <Show state={api}>
          {(c) =>
            c === null ? null : (
              <MetricTile
                label={<CostLabel metricId="M30" />}
                value={c.total}
                format="currency"
                metricId="M30"
              />
            )
          }
        </Show>
        <Show state={perPr}>
          {(avg) =>
            avg === null && person ? null : (
              <MetricTile
                label={
                  <>
                    <CostLabel metricId="M36" /> per merged PR
                  </>
                }
                value={avg}
                format="currency"
                metricId="M36"
                empty="Not enough history"
                help={`Covers ${clipToYear(scope).join(" to ")}: the year of the end date.`}
              />
            )
          }
        </Show>
        <Show state={unlanded}>
          {(share) =>
            share === null && (person || mode === "repo") ? null : (
              <MetricTile
                label="Share of cost that did not land"
                value={share}
                format="percent"
                metricId="M38"
                empty="Not enough history"
              />
            )
          }
        </Show>
      </div>
      <Show state={api}>
        {(c) =>
          c === null ? null : (
            <DataTable
              caption="API-equivalent cost by tool and model"
              filename="api-equivalent-cost.csv"
              rows={c.byTool}
              rowKey={(r) => `${r.tool}|${r.model}`}
              columns={[
                { header: "Tool", value: (r) => r.tool },
                { header: "Model", value: (r) => r.model },
                {
                  header: "API-equivalent cost (M30)",
                  value: (r) => r.cost,
                  render: (r) => formatValue(r.cost, "currency"),
                },
              ]}
            />
          )
        }
      </Show>
    </Section>
  );
}

function Budget({ teamId }: { teamId: string }) {
  const state = useLoad(() => apiGet<BudgetStatus>("/v1/budgets/status"), teamId);
  return (
    <Section title="Budget">
      <Show state={state}>
        {(b) => {
          // person budgets are not a team's: the status route lists every person budget the caller may see
          const rows = b.rows.filter((r) => r.scope_kind === "team" && r.scope_id === teamId);
          return rows.length === 0 ? (
            <p className={styles.note}>No budget is set for this team.</p>
          ) : (
            <>
              {rows.map((r) => (
                <div key={`${r.scope_kind}-${r.scope_id ?? ""}`} data-testid="budget-row">
                  <p>
                    <strong>{r.name}</strong>: {formatValue(r.spent_usd, "currency")} of{" "}
                    {formatValue(r.budget_usd, "currency")} in {b.month} ({formatValue(r.ratio, "percent")}){" "}
                    <abbr
                      className={styles.metricId}
                      title="Spend against budget: the calendar-month API-equivalent cost of the scope against its monthly budget."
                    >
                      M44
                    </abbr>
                  </p>
                  <div
                    className={styles.bar}
                    role="img"
                    aria-label={`${r.name} budget used ${formatValue(r.ratio, "percent")}`}
                  >
                    {r.by_model.map((m, i) => (
                      <div
                        key={m.model}
                        className={styles.seg}
                        style={{
                          width: `${String(Math.min(100, (m.spent_usd / r.budget_usd) * 100))}%`,
                          opacity: 1 - (i % 4) * 0.2,
                        }}
                        title={`${m.model}: ${formatValue(m.spent_usd, "currency")}`}
                      />
                    ))}
                  </div>
                  <ul className={styles.legend}>
                    {r.by_model.map((m) => (
                      <li key={m.model}>
                        {m.model}: {formatValue(m.spent_usd, "currency")}
                      </li>
                    ))}
                  </ul>
                </div>
              ))}
            </>
          );
        }}
      </Show>
    </Section>
  );
}

function LeadTime({ scope }: { scope: Scope }) {
  const state = useLoad(() => leadTime(scope), JSON.stringify(scope));
  return (
    <Section title="Delivery">
      <Show state={state}>
        {(l) => (
          <div className={styles.tiles}>
            <MetricTile
              label="Lead time to production (median)"
              value={l.p50Hours}
              format="hours"
              metricId="M27"
              empty={l.configured ? "No data for this period" : "Production signal not configured"}
            />
          </div>
        )}
      </Show>
    </Section>
  );
}

/** The sections of the org, team and repo dashboards (DSH-013 to DSH-017): the scope differs, the sections do not. */
export function Overview({ slug, mode, teamId, repoId, repoUrl, before }: OverviewProps) {
  const { session } = useSession();
  const canViewPeople = session?.org?.can_view_people === true;
  const [range, setRange] = useRange();
  const threshold = useThreshold();
  const params = useSearchParams();
  const wanted = params.get("person") ?? "";
  const [person, setPerson] = useState(wanted);
  const base: Scope = {
    from: range.from,
    to: range.to,
    ...(teamId === undefined ? {} : { teamId }),
    ...(repoId === undefined ? {} : { repoId }),
    ...(repoUrl === undefined ? {} : { repoUrl }),
  };
  // a `?person=` parameter is ignored, with a notice, for a caller who may not see people (PRV-008)
  const personId = canViewPeople && person !== "" ? person : undefined;
  const scope: Scope = personId === undefined ? base : { ...base, personId };
  return (
    <div className={styles.page}>
      <div className={styles.controls}>
        <RangePicker range={range} onChange={setRange} />
        {mode === "org" || mode === "team" ? (
          <TeamPicker slug={slug} {...(teamId === undefined ? {} : { current: teamId })} />
        ) : null}
        {mode === "org" ? null : <PersonFilter scope={base} value={person} onChange={setPerson} />}
      </div>
      {session !== null && wanted !== "" && !canViewPeople ? (
        <p role="status">Per-person views are not available</p>
      ) : null}
      {before}
      <Q1 scope={scope} threshold={threshold} mode={mode} />
      {personId === undefined ? (
        <FunnelSection scope={scope} />
      ) : (
        <p className={styles.note}>The funnel is not available for a single person.</p>
      )}
      {mode === "repo" ? <LeadTime scope={scope} /> : null}
      <CostSection scope={scope} mode={mode} />
      {mode === "team" && teamId !== undefined ? <Budget teamId={teamId} /> : null}
      <Section title="Line survival" question="Do AI lines last as long as human lines?">
        <p className={styles.note}>Line survival (M15) arrives in Phase 2.</p>
      </Section>
    </div>
  );
}

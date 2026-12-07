"use client";

import { useCallback, useEffect, useState } from "react";
import { Button } from "@/components/Button";
import { ErrorBanner } from "@/components/ErrorBanner";
import { Field } from "@/components/Field";
import { Table } from "@/components/Table";
import { apiGet, apiSend } from "@/lib/api";
import styles from "./admin.module.css";
import { AccessWindows } from "./AccessWindows";
import { Dialog, failure, useOnce } from "./common";

// ADM-002, PRV-002, PRV-009, RET-012, ADM-010 (docs/tasks/T40-admin.md, "Pages", `/admin/settings`).
type Source = "org" | "deployment" | "builtin";
type Item = { key: string; value: unknown; source: Source; locked: boolean };
type Kind = "toggle" | "switch" | "transcripts" | "int" | "intNull" | "ratio" | "list" | "patterns" | "seats";
type Meta = {
  key: string;
  label: string;
  help: string;
  kind: Kind;
  min?: number;
  max?: number;
  nullLabel?: string;
};

const PER_PERSON_SENTENCE =
  "Turn on per-person views for managers only after HR, legal and works-council sign-off (D22). Org admins already see person-level data, audit-logged.";

const SETTINGS: Meta[] = [
  {
    key: "per_person_views",
    label: "Per-person views for managers",
    help: "Lets managers see data of the people in the teams they manage. Off by default.",
    kind: "toggle",
  },
  {
    key: "privacy.admin_access_requires_reason",
    label: "Reason required for admin access to person-level data",
    help: "When on, org admins and platform superusers and analysts must state a reason and open a short access window (5 minutes to 8 hours) before they read another person's data or transcripts. Each window and each read is audit-logged. On by default.",
    kind: "switch",
  },
  {
    key: "privacy.per_line_agent_visible",
    label: "Show agent, model and session of a pull request to everyone",
    help: "Applies to the line view of a pull request and to its session list. When off, the agent, model and session key are shown only to people who may see the pull request's authors and the session's owner; everyone else sees \"not shown\". Cost is not affected: it follows its own rule. Off by default.",
    kind: "toggle",
  },
  {
    key: "min_team_size",
    label: "Minimum team size",
    help: "Teams smaller than this are merged into their parent team in every report.",
    kind: "int",
    min: 1,
  },
  {
    key: "low_coverage_threshold",
    label: "Low coverage threshold",
    help: "A coverage below this share (0 to 1) is flagged as low.",
    kind: "ratio",
  },
  {
    key: "leaver_processing_days",
    label: "Leaver processing",
    help: "Number of days: people deactivated in Entra have their credentials revoked by leaver processing that many days later (1 to 60). Choose Never to leave it to an administrator.",
    kind: "intNull",
    min: 1,
    max: 60,
    nullLabel: "Never",
  },
  {
    key: "untracked_grace_hours",
    label: "Untracked grace (hours)",
    help: "How long a landed commit without a note stays pending before it counts as untracked.",
    kind: "int",
    min: 1,
  },
  {
    key: "late_note_reconcile_days",
    label: "Late note window (days)",
    help: "A note that arrives within this many days of landing is reconciled with the commit.",
    kind: "int",
    min: 1,
  },
  {
    key: "github_backfill_days",
    label: "GitHub backfill (days)",
    help: "How far back the first GitHub sync reads pull requests.",
    kind: "int",
    min: 1,
  },
  {
    key: "personal_key_days",
    label: "Personal key lifetime (days)",
    help: "Personal API keys expire after this many days.",
    kind: "int",
    min: 1,
  },
  {
    key: "retention_days.transcripts",
    label: "Keep transcripts (days)",
    help: "Session transcripts (prompts, responses and tool events) are kept forever unless you choose a number of days. Once you choose a number, a daily job permanently deletes transcript events older than that, for this organisation only; the deletion is recorded in the audit log and cannot be undone. Attribution numbers and costs are not deleted.",
    kind: "transcripts",
    min: 1,
    max: 36_500,
    nullLabel: "Keep forever",
  },
  {
    key: "retention_days.review_bodies",
    label: "Keep review bodies (days)",
    help: "Review and comment bodies older than this are deleted.",
    kind: "intNull",
    min: 1,
    nullLabel: "Keep forever",
  },
  {
    key: "retention_days.raw_uploads",
    label: "Keep raw uploads (days)",
    help: "Archived raw uploads older than this are deleted.",
    kind: "intNull",
    min: 1,
    nullLabel: "Keep forever",
  },
  {
    key: "retention_days.quarantine",
    label: "Keep OTel quarantine (days)",
    help: "Quarantined OTel data older than this is deleted.",
    kind: "intNull",
    min: 1,
    nullLabel: "Keep forever",
  },
  {
    key: "pending_upload_hold_days",
    label: "Hold uploads of pending people (days)",
    help: "Uploads of people awaiting join approval are held this many days (0 to 60).",
    kind: "int",
    min: 0,
    max: 60,
  },
  {
    key: "pending_upload_quota_mb",
    label: "Pending upload quota (MB)",
    help: "The most one pending person may have held (1 to 10000).",
    kind: "int",
    min: 1,
    max: 10_000,
  },
  {
    key: "join_request_retry_days",
    label: "Join request retry (days)",
    help: "A rejected person may ask again after this many days (1 to 365).",
    kind: "int",
    min: 1,
    max: 365,
  },
  {
    key: "cost_allocation_days",
    label: "Cost allocation window (days)",
    help: "How far back session cost is allocated to commits (7 to 400).",
    kind: "int",
    min: 7,
    max: 400,
  },
  {
    key: "unlanded_settle_days",
    label: "Unlanded cost settle (days)",
    help: "Cost of work that never landed is counted as unlanded after this many days (1 to 90).",
    kind: "int",
    min: 1,
    max: 90,
  },
  {
    key: "production_environments",
    label: "Production environments",
    help: "Deployment environment names that count as production.",
    kind: "list",
  },
  {
    key: "prompt_exclusion_patterns",
    label: "Prompt exclusion patterns",
    help: "Repositories whose URL matches a pattern (case-insensitive; * matches any characters) never have prompts or transcripts stored. Exclusion applies to new uploads only: rows already stored are not redacted.",
    kind: "patterns",
  },
  {
    key: "auth.email_code_enabled",
    label: "Sign-in with an emailed code",
    help: "On by default. Turn it off to refuse emailed sign-in codes for the members of this organisation (the login page then hides the option for them). It does not affect single sign-on, and other organisations are not affected. A platform administrator can also switch emailed codes off for the whole deployment.",
    kind: "switch",
  },
  {
    key: "github.identity_pat_enabled",
    label: "Use the deployment's GitHub identity token",
    help: "On by default. The deployment may hold a read-only GitHub token that looks up SAML and SCIM identities for the organisations it serves. Turn this off to stop it being used for this organisation. People are still matched by commit email, by their own GitHub sign-in link and by the identity queue.",
    kind: "switch",
  },
  {
    key: "seat_costs",
    label: "Seat costs",
    help: "Monthly price per seat, by product.",
    kind: "seats",
  },
];

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const asStrings = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
const asSeats = (v: unknown): SeatDraft[] =>
  Array.isArray(v)
    ? v.filter(isRecord).map((s) => ({
        product: typeof s.product === "string" ? s.product : "",
        monthly_price: typeof s.monthly_price === "number" ? String(s.monthly_price) : "",
        currency: typeof s.currency === "string" ? s.currency : "USD",
        licence_group_id: typeof s.licence_group_id === "string" ? s.licence_group_id : "",
      }))
    : [];

type SeatDraft = { product: string; monthly_price: string; currency: string; licence_group_id: string };
type Save = (value: unknown) => void;
type Preview = { pattern: string; repos: { repo_id: string; full_name: string; via_alias: boolean }[] }[];

const SOURCE_LABEL: Record<Source, string> = {
  org: "set for this organisation",
  deployment: "deployment default",
  builtin: "built-in default",
};

function parseInteger(text: string): number | null {
  const n = Number(text);
  return text.trim() !== "" && Number.isInteger(n) ? n : null;
}

// ---- one editor per kind ---------------------------------------------------------------------------------------------

/** An on or off setting with no sign-off step: the current state and a button for the other one. */
function Switch({ current, disabled, save }: { current: boolean; disabled: boolean; save: Save }) {
  return (
    <div>
      <p>
        Currently <strong>{current ? "on" : "off"}</strong>.
      </p>
      <Button variant="secondary" disabled={disabled} onClick={() => save(!current)}>
        {current ? "Turn off" : "Turn on"}
      </Button>
    </div>
  );
}

function Toggle({ current, disabled, save }: { current: boolean; disabled: boolean; save: Save }) {
  const [confirming, setConfirming] = useState(false);
  const [typed, setTyped] = useState("");
  return (
    <div>
      <p>
        Currently <strong>{current ? "on" : "off"}</strong>.
      </p>
      {current ? (
        <Button variant="secondary" disabled={disabled} onClick={() => save(false)}>
          Turn off
        </Button>
      ) : (
        <Button disabled={disabled || confirming} onClick={() => setConfirming(true)}>
          Turn on
        </Button>
      )}
      {confirming ? (
        <Dialog title="Turn on per-person views?">
          <p>{PER_PERSON_SENTENCE}</p>
          <Field
            label="Type ENABLE to confirm"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            autoComplete="off"
          />
          <div className={styles.actions}>
            <Button
              variant="danger"
              disabled={typed !== "ENABLE"}
              onClick={() => {
                save(true);
                setConfirming(false);
                setTyped("");
              }}
            >
              Enable per-person views
            </Button>
            <Button
              variant="secondary"
              onClick={() => {
                setConfirming(false);
                setTyped("");
              }}
            >
              Cancel
            </Button>
          </div>
        </Dialog>
      ) : null}
    </div>
  );
}

type TranscriptPreview = { days: number; cutoff: string; events: number };

/** Keep forever, or a number of days; a finite value is confirmed with the dry-run count of the next purge (ADM1). */
function TranscriptEditor({
  meta,
  current,
  disabled,
  save,
  onError,
}: {
  meta: Meta;
  current: number | null;
  disabled: boolean;
  save: Save;
  onError: (m: string) => void;
}) {
  const [never, setNever] = useState(current === null);
  const [text, setText] = useState(current === null ? "" : String(current));
  const [preview, setPreview] = useState<TranscriptPreview | null>(null);

  const submit = () => {
    if (never) {
      save(null);
      return;
    }
    const n = parseInteger(text);
    if (n === null || n < 1 || n > (meta.max ?? 36_500)) {
      onError(`${meta.label}: enter a whole number from 1 to ${String(meta.max ?? 36_500)}.`);
      return;
    }
    apiGet<TranscriptPreview>(`/v1/admin/retention/transcripts/preview?days=${String(n)}`).then(
      setPreview,
      (e: unknown) => onError(failure(e)),
    );
  };

  return (
    <div>
      <label>
        <input type="radio" name="transcript-retention" checked={never} onChange={() => setNever(true)} />{" "}
        Keep forever
      </label>{" "}
      <label>
        <input type="radio" name="transcript-retention" checked={!never} onChange={() => setNever(false)} />{" "}
        Delete transcripts older than a number of days
      </label>
      {never ? null : (
        <Field
          label={meta.label}
          type="number"
          inputMode="numeric"
          min={1}
          max={meta.max}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      )}
      <Button disabled={disabled} onClick={submit}>
        Save
      </Button>
      {preview === null ? null : (
        <Dialog title="Delete old transcripts?">
          <p>
            The next daily run will permanently delete{" "}
            <strong>{preview.events.toLocaleString("en-US")} transcript events</strong> older than{" "}
            {preview.days} days (before {preview.cutoff.slice(0, 10)}) from this organisation, and then keep
            deleting anything that grows older than that. This cannot be undone. Choose Keep forever to stop.
          </p>
          <div className={styles.actions}>
            <Button
              variant="danger"
              onClick={() => {
                save(preview.days);
                setPreview(null);
              }}
            >
              Delete after {preview.days} days
            </Button>
            <Button variant="secondary" onClick={() => setPreview(null)}>
              Cancel
            </Button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

function IntEditor({
  meta,
  current,
  disabled,
  save,
  onError,
}: {
  meta: Meta;
  current: number | null;
  disabled: boolean;
  save: Save;
  onError: (m: string) => void;
}) {
  const nullable = meta.kind === "intNull";
  const [never, setNever] = useState(nullable && current === null);
  const [text, setText] = useState(current === null ? "" : String(current));
  const [confirming, setConfirming] = useState<number | null>(null);
  const lowering = meta.key === "min_team_size";

  const submit = () => {
    if (never) {
      save(null);
      return;
    }
    const n = parseInteger(text);
    if (n === null || n < (meta.min ?? 1) || (meta.max !== undefined && n > meta.max)) {
      onError(
        `${meta.label}: enter a whole number from ${String(meta.min ?? 1)}${meta.max === undefined ? "" : ` to ${String(meta.max)}`}.`,
      );
      return;
    }
    if (lowering && current !== null && n < current) {
      setConfirming(n);
      return;
    }
    save(n);
  };

  return (
    <div>
      {nullable ? (
        <label>
          <input type="checkbox" checked={never} onChange={(e) => setNever(e.target.checked)} />{" "}
          {meta.nullLabel}
        </label>
      ) : null}
      {never ? null : (
        <Field
          label={meta.label}
          type="number"
          inputMode="numeric"
          min={meta.min}
          max={meta.max}
          value={text}
          onChange={(e) => setText(e.target.value)}
        />
      )}
      <Button disabled={disabled} onClick={submit}>
        Save
      </Button>
      {confirming === null ? null : (
        <Dialog title="Show smaller teams?">
          <p>
            Lowering the minimum team size to {confirming} means teams of {confirming} or more people become
            visible on their own, where today they are merged into their parent team. Continue?
          </p>
          <div className={styles.actions}>
            <Button
              onClick={() => {
                save(confirming);
                setConfirming(null);
              }}
            >
              Confirm
            </Button>
            <Button variant="secondary" onClick={() => setConfirming(null)}>
              Cancel
            </Button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

function RatioEditor({
  current,
  disabled,
  save,
  onError,
}: {
  current: number;
  disabled: boolean;
  save: Save;
  onError: (m: string) => void;
}) {
  const [text, setText] = useState(String(current));
  return (
    <div>
      <Field
        label="Low coverage threshold"
        type="number"
        step="0.01"
        min={0}
        max={1}
        value={text}
        onChange={(e) => setText(e.target.value)}
      />
      <Button
        disabled={disabled}
        onClick={() => {
          const n = Number(text);
          if (text.trim() === "" || !Number.isFinite(n) || n < 0 || n > 1) {
            onError("Low coverage threshold: enter a number from 0 to 1.");
            return;
          }
          save(n);
        }}
      >
        Save
      </Button>
    </div>
  );
}

function ListEditor({
  label,
  current,
  disabled,
  save,
  onError,
  patterns,
}: {
  label: string;
  current: string[];
  disabled: boolean;
  save: Save;
  onError: (m: string) => void;
  patterns: boolean;
}) {
  const [items, setItems] = useState<string[]>(current);
  const [adding, setAdding] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [unmatched, setUnmatched] = useState<string[] | null>(null);

  const add = () => {
    const v = adding.trim();
    if (v !== "" && !items.includes(v)) {
      setItems([...items, v]);
      setPreview(null);
    }
    setAdding("");
  };

  const runPreview = async (): Promise<Preview | null> => {
    try {
      const r = await previewPatterns(items);
      setPreview(r.items);
      return r.items;
    } catch (e) {
      onError(failure(e));
      return null;
    }
  };

  const submit = () => {
    if (!patterns) {
      save(items);
      return;
    }
    void runPreview().then((p) => {
      if (p === null) {
        return;
      }
      const none = p.filter((x) => x.repos.length === 0).map((x) => x.pattern);
      if (none.length > 0) {
        setUnmatched(none);
      } else {
        save(items);
      }
    });
  };

  return (
    <div>
      {patterns ? (
        <p className={styles.warn}>
          Exclusion applies to new uploads only. Prompts and transcripts already stored for a repository you
          add here are not redacted.
        </p>
      ) : null}
      <ul className={styles.list} aria-label={`${label} entries`}>
        {items.map((it) => {
          const found = preview?.find((x) => x.pattern === it);
          return (
            <li key={it}>
              <code className={styles.mono}>{it}</code>
              <Button
                variant="secondary"
                disabled={disabled}
                onClick={() => {
                  setItems(items.filter((x) => x !== it));
                  setPreview(null);
                }}
              >
                Remove {it}
              </Button>
              {found === undefined ? null : found.repos.length === 0 ? (
                <span className={styles.warn}>Matches no repository</span>
              ) : (
                <span>
                  Matches:{" "}
                  {found.repos
                    .map((r) => `${r.full_name}${r.via_alias ? " (via fork alias)" : ""}`)
                    .join(", ")}
                </span>
              )}
            </li>
          );
        })}
      </ul>
      <div className={styles.actions}>
        <Field
          label={patterns ? "Add a pattern" : "Add an entry"}
          value={adding}
          onChange={(e) => setAdding(e.target.value)}
          autoComplete="off"
        />
        <Button variant="secondary" disabled={disabled} onClick={add}>
          Add
        </Button>
      </div>
      <div className={styles.actions}>
        {patterns ? (
          <Button
            variant="secondary"
            onClick={() => {
              void runPreview();
            }}
          >
            Preview matches
          </Button>
        ) : null}
        <Button disabled={disabled} onClick={submit}>
          Save
        </Button>
      </div>
      {unmatched === null ? null : (
        <Dialog title="Patterns that match no repository">
          <p>These patterns match no repository today: {unmatched.join(", ")}. Save them anyway?</p>
          <div className={styles.actions}>
            <Button
              onClick={() => {
                save(items);
                setUnmatched(null);
              }}
            >
              Save anyway
            </Button>
            <Button variant="secondary" onClick={() => setUnmatched(null)}>
              Cancel
            </Button>
          </div>
        </Dialog>
      )}
    </div>
  );
}

function previewPatterns(patterns: string[]): Promise<{ items: Preview }> {
  return apiSend<{ items: Preview }>("POST", "/v1/admin/prompt-exclusion/preview", { patterns });
}

function SeatsEditor({
  current,
  disabled,
  save,
  onError,
}: {
  current: SeatDraft[];
  disabled: boolean;
  save: Save;
  onError: (m: string) => void;
}) {
  const [rows, setRows] = useState<SeatDraft[]>(current);
  const edit = (i: number, patch: Partial<SeatDraft>) =>
    setRows(rows.map((r, at) => (at === i ? { ...r, ...patch } : r)));
  return (
    <div>
      <Table caption="Seat costs" head={["Product", "Monthly price", "Currency", "Licence group id", ""]}>
        {rows.map((r, i) => (
          <tr key={i}>
            <td>
              <Field
                label={`Product ${String(i + 1)}`}
                value={r.product}
                onChange={(e) => edit(i, { product: e.target.value })}
              />
            </td>
            <td>
              <Field
                label={`Monthly price ${String(i + 1)}`}
                inputMode="decimal"
                value={r.monthly_price}
                onChange={(e) => edit(i, { monthly_price: e.target.value })}
              />
            </td>
            <td>
              <Field
                label={`Currency ${String(i + 1)}`}
                value={r.currency}
                onChange={(e) => edit(i, { currency: e.target.value.toUpperCase() })}
              />
            </td>
            <td>
              <Field
                label={`Licence group id ${String(i + 1)}`}
                value={r.licence_group_id}
                onChange={(e) => edit(i, { licence_group_id: e.target.value })}
              />
            </td>
            <td>
              <Button
                variant="secondary"
                disabled={disabled}
                onClick={() => setRows(rows.filter((_, at) => at !== i))}
              >
                Remove row {i + 1}
              </Button>
            </td>
          </tr>
        ))}
      </Table>
      <div className={styles.actions}>
        <Button
          variant="secondary"
          disabled={disabled}
          onClick={() =>
            setRows([...rows, { product: "", monthly_price: "", currency: "USD", licence_group_id: "" }])
          }
        >
          Add a row
        </Button>
        <Button
          disabled={disabled}
          onClick={() => {
            const value = rows.map((r) => ({
              product: r.product.trim(),
              monthly_price: Number(r.monthly_price),
              currency: r.currency.trim(),
              licence_group_id: r.licence_group_id.trim() === "" ? null : r.licence_group_id.trim(),
            }));
            if (value.some((v) => !Number.isFinite(v.monthly_price))) {
              onError("Seat costs: every price must be a number.");
              return;
            }
            save(value);
          }}
        >
          Save
        </Button>
      </div>
    </div>
  );
}

// ---- one setting -----------------------------------------------------------------------------------------------------

function SettingCard({ meta, item, onChanged }: { meta: Meta; item: Item; onChanged: () => Promise<void> }) {
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const once = useOnce();
  const titleId = `setting-${meta.key}`;
  const disabled = item.locked || once.busy;

  const save: Save = (value) => {
    setError(null);
    setNotice(null);
    once.run(async () => {
      try {
        await apiSend("PUT", `/v1/admin/settings/${encodeURIComponent(meta.key)}`, { value });
        setNotice("Saved.");
        await onChanged();
      } catch (e) {
        setError(failure(e));
      }
    });
  };

  const reset = () => {
    setError(null);
    setNotice(null);
    once.run(async () => {
      try {
        await apiSend("DELETE", `/v1/admin/settings/${encodeURIComponent(meta.key)}`);
        setNotice("Reset to the deployment default.");
        await onChanged();
      } catch (e) {
        setError(failure(e));
      }
    });
  };

  const value = item.value;
  let editor;
  switch (meta.kind) {
    case "toggle":
      editor = <Toggle current={value === true} disabled={disabled} save={save} />;
      break;
    case "switch":
      editor = <Switch current={value === true} disabled={disabled} save={save} />;
      break;
    case "transcripts":
      editor = (
        <TranscriptEditor
          key={JSON.stringify(value)}
          meta={meta}
          current={typeof value === "number" ? value : null}
          disabled={disabled}
          save={save}
          onError={setError}
        />
      );
      break;
    case "int":
    case "intNull":
      editor = (
        <IntEditor
          key={JSON.stringify(value)}
          meta={meta}
          current={typeof value === "number" ? value : null}
          disabled={disabled}
          save={save}
          onError={setError}
        />
      );
      break;
    case "ratio":
      editor = (
        <RatioEditor
          key={JSON.stringify(value)}
          current={typeof value === "number" ? value : 0}
          disabled={disabled}
          save={save}
          onError={setError}
        />
      );
      break;
    case "list":
    case "patterns":
      editor = (
        <ListEditor
          key={JSON.stringify(value)}
          label={meta.label}
          current={asStrings(value)}
          disabled={disabled}
          save={save}
          onError={setError}
          patterns={meta.kind === "patterns"}
        />
      );
      break;
    case "seats":
      editor = (
        <SeatsEditor
          key={JSON.stringify(value)}
          current={asSeats(value)}
          disabled={disabled}
          save={save}
          onError={setError}
        />
      );
      break;
  }

  return (
    <section className={styles.setting} aria-labelledby={titleId}>
      <h3 id={titleId}>{meta.label}</h3>
      <p className={styles.muted}>
        {meta.help} <span className={styles.badge}>{SOURCE_LABEL[item.source]}</span>
        {item.locked ? (
          <>
            {" "}
            <span className={styles.warn}>Locked: this value is set for the whole deployment.</span>
          </>
        ) : null}
      </p>
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {notice === null ? null : <p role="status">{notice}</p>}
      {editor}
      {item.source === "org" && !item.locked ? (
        <p>
          <Button variant="secondary" disabled={once.busy} onClick={reset}>
            Reset to deployment default
          </Button>
        </p>
      ) : null}
    </section>
  );
}

export function Settings() {
  const [items, setItems] = useState<Item[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      const r = await apiGet<{ items: Item[] }>("/v1/admin/settings");
      setItems(r.items);
    } catch (e) {
      setError(failure(e));
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div>
      <h1>Settings</h1>
      <p>Each change is saved on its own and recorded in the audit log.</p>
      <AccessWindows />
      {error === null ? null : <ErrorBanner>{error}</ErrorBanner>}
      {items === null ? (
        <p aria-busy="true">Loading…</p>
      ) : (
        SETTINGS.map((meta) => {
          const item = items.find((i) => i.key === meta.key);
          return item === undefined ? null : (
            <SettingCard key={meta.key} meta={meta} item={item} onChanged={load} />
          );
        })
      )}
    </div>
  );
}

import Link from "next/link";
import type { PrAttributionResponse } from "@/lib/metrics";
import styles from "./dashboard.module.css";

type FileLines = PrAttributionResponse["files"][number]["lines"];
type Kind = FileLines[number]["kind"];
type Run = {
  kind: Kind;
  from: number;
  to: number;
  session_key: string | null;
  agent: string | null;
  model: string | null;
};

/** The api sends null agent, model and session key for lines whose session owner the caller may not see (PRV1). */
const NOT_SHOWN = "not shown";
const LETTER: Record<Kind, string> = { ai: "A", human: "H", untracked: "U" };
const WORD: Record<Kind, string> = { ai: "AI", human: "Human", untracked: "Untracked" };

/** Consecutive lines of the same kind, session, agent and model share one row. */
export function toRuns(lines: FileLines): Run[] {
  const runs: Run[] = [];
  for (const l of lines) {
    const last = runs.at(-1);
    if (
      last !== undefined &&
      last.to + 1 === l.line &&
      last.kind === l.kind &&
      last.session_key === l.session_key &&
      last.agent === l.agent &&
      last.model === l.model
    ) {
      last.to = l.line;
    } else {
      runs.push({
        kind: l.kind,
        from: l.line,
        to: l.line,
        session_key: l.session_key,
        agent: l.agent,
        model: l.model,
      });
    }
  }
  return runs;
}

export function countKinds(lines: FileLines): Record<Kind, number> {
  const counts: Record<Kind, number> = { ai: 0, human: 0, untracked: 0 };
  for (const l of lines) {
    counts[l.kind] += 1;
  }
  return counts;
}

function Counts({ counts }: { counts: Record<Kind, number> }) {
  return (
    <span>
      AI {counts.ai}, Human {counts.human}, Untracked {counts.untracked}
    </span>
  );
}

/**
 * Line attribution of a PR (DSH-020): each file collapsible, each run of lines marked with a letter in the gutter (A, H, U)
 * as well as the colour. Hovering an AI line shows agent and model. A transcript link exists only for the sessions in
 * `transcriptKeys` (the ones `can_open_transcript` allows). There is no person name or per-person total (PRV-013).
 */
export function AttributionDiff({
  files,
  truncated,
  transcriptKeys,
  slug,
}: {
  files: PrAttributionResponse["files"];
  truncated: boolean;
  transcriptKeys: ReadonlySet<string>;
  slug: string;
}) {
  const total = countKinds(files.flatMap((f) => f.lines));
  return (
    <div data-testid="attribution">
      <div className={styles.legend}>
        <span>
          <span className={styles.swatchAi} />A = AI
        </span>
        <span>
          <span className={styles.swatchHuman} />H = Human
        </span>
        <span>
          <span className={styles.swatchUntracked} />U = Untracked
        </span>
      </div>
      {truncated ? (
        <p className={styles.note}>
          This pull request is too large to list line by line, and line counts are not available for it (
          {files.length} files changed). The % AI above covers the whole pull request.
        </p>
      ) : (
        <p data-testid="attribution-counts">
          <Counts counts={total} /> ({files.length} files)
        </p>
      )}
      {truncated
        ? null
        : files.map((f) => (
            <details key={f.path} className={styles.file}>
              <summary>
                {f.path} <Counts counts={countKinds(f.lines)} />
              </summary>
              <ul className={styles.lines}>
                {toRuns(f.lines).map((r) => (
                  <li
                    key={`${String(r.from)}-${r.kind}`}
                    className={styles.run}
                    data-kind={r.kind}
                    title={
                      r.kind === "ai" ? `${r.agent ?? NOT_SHOWN}, ${r.model ?? NOT_SHOWN}` : WORD[r.kind]
                    }
                  >
                    <span className={styles.gutter} aria-label={WORD[r.kind]}>
                      {LETTER[r.kind]}
                    </span>
                    <span>{r.from === r.to ? String(r.from) : `${String(r.from)}-${String(r.to)}`}</span>
                    {r.kind === "ai" && r.agent === null && r.model === null ? (
                      <span className={styles.note}>Agent and model: {NOT_SHOWN}</span>
                    ) : null}
                    {r.kind === "ai" && r.session_key !== null && transcriptKeys.has(r.session_key) ? (
                      <Link
                        className={styles.link}
                        href={`/o/${slug}/sessions/${encodeURIComponent(r.session_key)}`}
                      >
                        Transcript
                      </Link>
                    ) : null}
                  </li>
                ))}
              </ul>
            </details>
          ))}
    </div>
  );
}

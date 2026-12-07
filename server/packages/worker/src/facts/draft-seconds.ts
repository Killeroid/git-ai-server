// Time a pull request spent in draft (T30 step 4, 07 draft time). Pure: the events come from `pr_events`.
export interface DraftEvent {
  action: string;
  occurred_at: Date;
}

/**
 * Sums the draft periods. One starts at `opened` when the PR was opened as a draft (`ready_for_review_at` is later than
 * `opened_at`, a `ready_for_review` event comes before any `converted_to_draft`, or it is still a draft that was never
 * converted) and at every `converted_to_draft`; it
 * ends at `ready_for_review`, at `closed`, or at `now` for a PR still in draft.
 */
export function draftSeconds(
  events: readonly DraftEvent[],
  pr: { opened_at: Date; ready_for_review_at: Date | null; draft: boolean },
  now: Date,
): number {
  const sorted = [...events].sort((a, b) => a.occurred_at.getTime() - b.occurred_at.getTime());
  const firstReady = sorted.findIndex((e) => e.action === "ready_for_review");
  const firstConverted = sorted.findIndex((e) => e.action === "converted_to_draft");
  const openedAsDraft =
    (pr.ready_for_review_at !== null && pr.ready_for_review_at.getTime() > pr.opened_at.getTime()) ||
    (firstReady !== -1 && (firstConverted === -1 || firstReady < firstConverted)) ||
    (pr.draft && firstConverted === -1);
  let since: number | null = openedAsDraft ? pr.opened_at.getTime() : null;
  let total = 0;
  for (const e of sorted) {
    const at = e.occurred_at.getTime();
    if (e.action === "converted_to_draft") {
      since ??= at;
    } else if ((e.action === "ready_for_review" || e.action === "closed") && since !== null) {
      total += Math.max(0, at - since);
      since = null;
    }
  }
  if (since !== null) {
    total += Math.max(0, now.getTime() - since);
  }
  return Math.floor(total / 1000);
}

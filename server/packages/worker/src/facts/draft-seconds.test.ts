import { describe, expect, it } from "vitest";
import { draftSeconds, type DraftEvent } from "./draft-seconds.js";

const at = (hhmm: string): Date => new Date(`2026-11-01T${hhmm}:00Z`);
const ev = (action: string, hhmm: string): DraftEvent => ({ action, occurred_at: at(hhmm) });

describe("draftSeconds", () => {
  it("counts a PR opened as draft until ready_for_review", () => {
    const events = [ev("opened", "10:00"), ev("ready_for_review", "11:00"), ev("closed", "12:00")];
    expect(
      draftSeconds(
        events,
        { opened_at: at("10:00"), ready_for_review_at: at("11:00"), draft: false },
        at("13:00"),
      ),
    ).toBe(3600);
  });

  it("is 0 for a PR opened ready", () => {
    const events = [ev("opened", "10:00"), ev("closed", "12:00")];
    expect(
      draftSeconds(
        events,
        { opened_at: at("10:00"), ready_for_review_at: at("10:00"), draft: false },
        at("13:00"),
      ),
    ).toBe(0);
  });

  it("adds every converted_to_draft period and ends an open one at closed", () => {
    const events = [
      ev("opened", "10:00"),
      ev("converted_to_draft", "10:30"),
      ev("ready_for_review", "11:00"),
      ev("converted_to_draft", "11:30"),
      ev("closed", "12:00"),
    ];
    expect(
      draftSeconds(events, { opened_at: at("10:00"), ready_for_review_at: null, draft: false }, at("13:00")),
    ).toBe(1800 + 1800);
  });

  it("ends a PR still in draft at now", () => {
    expect(
      draftSeconds(
        [ev("opened", "10:00")],
        { opened_at: at("10:00"), ready_for_review_at: null, draft: true },
        at("10:10"),
      ),
    ).toBe(600);
  });

  it("treats a ready_for_review event before any conversion as an opening draft", () => {
    const events = [ev("ready_for_review", "10:20")];
    expect(
      draftSeconds(events, { opened_at: at("10:00"), ready_for_review_at: null, draft: false }, at("11:00")),
    ).toBe(1200);
  });
});

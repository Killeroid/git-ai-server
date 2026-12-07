// T25 unit tests for the pure helpers of the GitHub normalization (no database). GH-019.
import { describe, expect, it } from "vitest";
import { normalizeReviewState } from "./normalize.js";

describe("normalizeReviewState (GH-019)", () => {
  it.each([
    ["approved", "approved"],
    ["APPROVED", "approved"],
    ["changes_requested", "changes_requested"],
    ["CHANGES_REQUESTED", "changes_requested"],
    ["commented", "commented"],
    ["COMMENTED", "commented"],
    ["dismissed", "dismissed"],
    ["DISMISSED", "dismissed"],
  ] as const)("%s is %s", (input, expected) => {
    expect(normalizeReviewState(input)).toBe(expected);
  });

  it("pending reviews and unknown states are ignored", () => {
    expect(normalizeReviewState("pending")).toBeNull();
    expect(normalizeReviewState("PENDING")).toBeNull();
    expect(normalizeReviewState("something_new")).toBeNull();
  });
});

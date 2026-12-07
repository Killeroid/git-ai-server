// PRV2 unit tests (no stores): the pure parts of the reason step in `policy`. Implements PRV-005, PRV-006.
import { describe, expect, it } from "vitest";
import { AppError } from "../error.js";
import type { Tx } from "../db/index.js";
import { policy, type PersonAccess, type Principal } from "./index.js";

const ORG = "01920000-0000-7000-8000-000000000001";
const SELF = "01920000-0000-7000-8000-0000000000aa";
const ALICE = "01920000-0000-7000-8000-0000000000ab";
const BOB = "01920000-0000-7000-8000-0000000000ac";

function admin(access?: PersonAccess): Principal {
  return {
    kind: "user",
    person_id: SELF,
    org: {
      org_id: ORG,
      via: { kind: "membership", role: "admin" },
      ...(access === undefined ? {} : { person_access: access }),
    },
    platform: [],
  };
}

function analyst(access: PersonAccess): Principal {
  return {
    kind: "user",
    person_id: SELF,
    org: { org_id: ORG, via: { kind: "platform", role: "analyst" }, person_access: access },
    platform: [],
  };
}

const closed: PersonAccess = { required: true, all: false, person_ids: [] };
const everyone: PersonAccess = { required: true, all: true, person_ids: [] };
const named: PersonAccess = { required: true, all: false, person_ids: [ALICE] };
const off: PersonAccess = { required: false, all: false, person_ids: [] };

// viewablePeople reads no table for an admin or an analyst: a guard object that throws on any use
const noDb = new Proxy(
  {},
  {
    get(): never {
      throw AppError.internal("the policy must not query for this principal");
    },
  },
);
// eslint-disable-next-line @typescript-eslint/no-unsafe-type-assertion, @typescript-eslint/no-unsafe-class-instance-assignment -- see above
const tx = noDb as Tx;

describe("reasonRequired (PRV2)", () => {
  it("is true for an admin and an analyst without a covering window", () => {
    expect(policy.reasonRequired(admin(closed), ORG, ALICE)).toBe(true);
    expect(policy.reasonRequired(analyst(closed), ORG, ALICE)).toBe(true);
    expect(policy.reasonRequired(admin(named), ORG, BOB)).toBe(true);
    expect(policy.reasonRequired(admin(named), ORG, null)).toBe(true);
  });

  it("is false with a covering window, for oneself, with the setting off and outside the step", () => {
    expect(policy.reasonRequired(admin(everyone), ORG, ALICE)).toBe(false);
    expect(policy.reasonRequired(admin(everyone), ORG, null)).toBe(false);
    expect(policy.reasonRequired(admin(named), ORG, ALICE)).toBe(false);
    expect(policy.reasonRequired(admin(closed), ORG, SELF)).toBe(false);
    expect(policy.reasonRequired(admin(off), ORG, ALICE)).toBe(false);
    expect(policy.reasonRequired(admin(), ORG, ALICE)).toBe(false);
  });

  it("is false for a member, a manager and another org", () => {
    const member: Principal = {
      kind: "user",
      person_id: SELF,
      org: { org_id: ORG, via: { kind: "membership", role: "member" } },
      platform: [],
    };
    expect(policy.reasonRequired(member, ORG, ALICE)).toBe(false);
    expect(policy.reasonRequired(admin(closed), "01920000-0000-7000-8000-000000000002", ALICE)).toBe(false);
  });
});

describe("viewablePeople with a window (PRV2)", () => {
  it("is everyone only with an all-people window or with the setting off", async () => {
    expect(await policy.viewablePeople(tx, ORG, admin(everyone))).toEqual({ kind: "all" });
    expect(await policy.viewablePeople(tx, ORG, admin(off))).toEqual({ kind: "all" });
    expect(await policy.viewablePeople(tx, ORG, admin())).toEqual({ kind: "all" });
    expect(await policy.viewablePeople(tx, ORG, analyst(everyone))).toEqual({ kind: "all" });
  });

  it("is the caller alone without a window, and the named people with one", async () => {
    expect(await policy.viewablePeople(tx, ORG, admin(closed))).toEqual({ kind: "only", person_ids: [SELF] });
    expect(await policy.viewablePeople(tx, ORG, analyst(closed))).toEqual({
      kind: "only",
      person_ids: [SELF],
    });
    expect(await policy.viewablePeople(tx, ORG, admin(named))).toEqual({
      kind: "only",
      person_ids: [SELF, ALICE].sort(),
    });
  });
});

describe("transcripts and errors (PRV2)", () => {
  it("an admin reads a transcript only with a covering window; the owner always", () => {
    expect(policy.canReadTranscript(admin(closed), ALICE)).toBe(false);
    expect(policy.canReadTranscript(admin(named), ALICE)).toBe(true);
    expect(policy.canReadTranscript(admin(named), BOB)).toBe(false);
    expect(policy.canReadTranscript(admin(closed), SELF)).toBe(true);
    expect(policy.canReadTranscript(admin(closed), null)).toBe(false);
    expect(policy.canReadTranscript(admin(everyone), null)).toBe(true);
    expect(policy.canReadTranscript(admin(), ALICE)).toBe(true);
  });

  it("the denial is the reason error for an admin and the fallback for anyone else", () => {
    expect(policy.denial(admin(closed), ORG, AppError.perPersonDisabled())).toMatchObject({
      status: 403,
      code: "person_access_reason_required",
    });
    expect(policy.denial(admin(everyone), ORG, AppError.perPersonDisabled())).toMatchObject({
      code: "per_person_disabled",
    });
    expect(policy.transcriptDenial(analyst(closed), ORG, ALICE)).toMatchObject({ code: "forbidden" });
    expect(policy.transcriptDenial(admin(closed), ORG, ALICE)).toMatchObject({
      code: "person_access_reason_required",
    });
  });
});

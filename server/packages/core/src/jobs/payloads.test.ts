import { describe, expect, it } from "vitest";
import { isJobKind, JOB_KINDS, parsePayload, type NewJob } from "../jobs.js";
import {
  deliveryRefPayload,
  emptyPayload,
  githubBackfillPayload,
  identitySyncPayload,
  landedScanPayload,
  newJob,
  repoSyncPayload,
} from "./payloads.js";

const R = "01920000-0000-7000-8000-0000000000a1";
const P = "01920000-0000-7000-8000-0000000000a2";
const D = "01920000-0000-7000-8000-0000000000a3";
const O = "01920000-0000-7000-8000-0000000000a4";
const SHA = "abc123";

/** One entry per constructor: the job it builds and the 09 section 6.2 dedupe key (task T05 table). */
const CASES: [string, NewJob, string][] = [
  ["repoSync", newJob.repoSync(R), `repo_sync:${R}`],
  ["githubBackfill", newJob.githubBackfill(R, new Date("2026-01-01T00:00:00Z")), `backfill:${R}`],
  ["pushRecord", newJob.pushRecord("dl1"), "delivery:dl1"],
  ["landedScan", newJob.landedScan(R, "b1", SHA, P), `landed:${R}:${SHA}`],
  ["attributionFact", newJob.attributionFact(R, SHA), `attr:${R}:${SHA}`],
  ["noteArrived", newJob.noteArrived(SHA), `note:${SHA}`],
  ["prUpsert", newJob.prUpsert("dl2"), "delivery:dl2"],
  ["reviewUpsert", newJob.reviewUpsert("dl3"), "delivery:dl3"],
  ["reviewCommentUpsert", newJob.reviewCommentUpsert("dl4"), "delivery:dl4"],
  ["commentAttribution", newJob.commentAttribution(9007199254740991), "cattr:9007199254740991"],
  ["checkUpsert", newJob.checkUpsert("dl5"), "delivery:dl5"],
  ["deploymentUpsert", newJob.deploymentUpsert("dl6"), "delivery:dl6"],
  ["productionMark", newJob.productionMark(R, D), `prod:${D}`],
  ["identitySync", newJob.identitySync("all"), "identity:all"],
  ["reconcileSync", newJob.reconcileSync(P, "old", "new"), `rsync:${P}:new`],
  ["reconcileMerge", newJob.reconcileMerge(P), `rmerge:${P}`],
  ["prSnapshot", newJob.prSnapshot(P, SHA), `snap:${P}:${SHA}`],
  ["prFinal", newJob.prFinal(P), `final:${P}`],
  ["factsSync", newJob.factsSync(), "facts_sync"],
  ["sweep", newJob.sweep(), "sweep"],
  ["otelQuarantineReplay", newJob.otelQuarantineReplay("svc"), "oqr:svc"],
  ["otelSourceDiscovery", newJob.otelSourceDiscovery(), "osd"],
  ["personErasure", newJob.personErasure(D), `erase:${D}`],
  ["retentionEnforce", newJob.retentionEnforce(), "retention"],
  ["prAttributionRender", newJob.prAttributionRender(P, SHA), `pra:${P}:${SHA}`],
  ["seatSync", newJob.seatSync(), "seat_sync"],
  ["orgRemap", newJob.orgRemap(D, O), `remap:${D}`],
  ["platformRollup", newJob.platformRollup(), "platform_rollup"],
  ["pendingRelease", newJob.pendingRelease(D), `prel:${D}`],
  ["pendingPurge", newJob.pendingPurge(D), `ppur:${D}`],
  ["joinRequestExpiry", newJob.joinRequestExpiry(O), `jrexp:${O}`],
  ["costAllocation", newJob.costAllocation(O), `costalloc:${O}`],
  ["budgetCheck", newJob.budgetCheck(O), `budgetchk:${O}`],
];

describe("job payloads", () => {
  // PLT-001, PLT-007
  it("constructors_dedupe_keys", () => {
    expect(CASES).toHaveLength(33);
    for (const [name, job, key] of CASES) {
      expect(job.dedupe_key, name).toBe(key);
    }
    expect(JOB_KINDS).toHaveLength(33);
    expect(new Set(JOB_KINDS).size).toBe(33);
    // every kind has exactly one constructor
    expect(CASES.map(([, job]) => job.kind).sort()).toEqual([...JOB_KINDS].sort());
    expect(Object.keys(newJob)).toHaveLength(33);
    for (const kind of JOB_KINDS) {
      expect(isJobKind(kind)).toBe(true);
    }
    expect(isJobKind("nope")).toBe(false);
  });

  it("payloads_match_their_schemas", () => {
    expect(repoSyncPayload.parse(newJob.repoSync(R).payload)).toEqual({ repo_id: R });
    expect(
      githubBackfillPayload.parse(newJob.githubBackfill(R, new Date("2026-01-01T00:00:00Z")).payload),
    ).toEqual({ repo_id: R, since: "2026-01-01T00:00:00.000Z" });
    expect(deliveryRefPayload.parse(newJob.prUpsert("dl2").payload)).toEqual({ delivery_id: "dl2" });
    expect(landedScanPayload.parse(newJob.landedScan(R, "b", "a", null).payload).push_id).toBeNull();
    expect(identitySyncPayload.parse(newJob.identitySync("saml").payload)).toEqual({ scope: "saml" });
    expect(emptyPayload.parse(newJob.joinRequestExpiry(O).payload)).toEqual({});
  });

  it("parse_payload_rejects_bad_input_as_invalid_request", () => {
    expect(() => parsePayload(repoSyncPayload, { repo_id: 5 })).toThrow(/repo_id/);
    try {
      parsePayload(repoSyncPayload, {});
    } catch (e) {
      expect(e).toMatchObject({ kind: "invalid_request", status: 400 });
      return;
    }
    expect.unreachable("parsePayload accepted an empty payload");
  });
});

// Typed job payloads and the `newJob` constructors (09 section 6.2, 10 E1, 10 G36 item 5, 10 G40). Every enqueuer
// builds its job here so payload shapes and dedupe keys are identical everywhere.
import { z } from "zod";
import type { Uuid } from "../ids.js";
import type { NewJob } from "../jobs.js";

const uuid = z.uuid();

export const repoSyncPayload = z.object({ repo_id: uuid });
export const githubBackfillPayload = z.object({ repo_id: uuid, since: z.iso.datetime() });
/** The five webhook kinds and `push_record` (09 section 6.3). */
export const deliveryRefPayload = z.object({ delivery_id: z.string().min(1) });
export const landedScanPayload = z.object({
  repo_id: uuid,
  before_sha: z.string().min(1),
  after_sha: z.string().min(1),
  push_id: uuid.nullable(),
});
export const attributionFactPayload = z.object({ repo_id: uuid, commit_sha: z.string().min(1) });
export const noteArrivedPayload = z.object({ commit_sha: z.string().min(1) });
export const commentAttributionPayload = z.object({ comment_id: z.number().int().nonnegative() });
export const productionMarkPayload = z.object({ repo_id: uuid, deployment_id: uuid });
export const identitySyncPayload = z.object({ scope: z.enum(["saml", "commit_correlation", "all"]) });
export const reconcileSyncPayload = z.object({
  pr_id: uuid,
  previous_head_sha: z.string().min(1),
  head_sha: z.string().min(1),
});
export const reconcileMergePayload = z.object({ pr_id: uuid });
export const prSnapshotPayload = z.object({ pr_id: uuid, head_sha: z.string().min(1) });
export const prFinalPayload = z.object({ pr_id: uuid });
export const otelQuarantineReplayPayload = z.object({ service_name: z.string().min(1) });
export const personErasurePayload = z.object({ erasure_request_id: uuid });
export const prAttributionRenderPayload = z.object({ pr_id: uuid, head_sha: z.string().min(1) });
export const orgRemapPayload = z.object({ installation_id: uuid, to_org: uuid });
export const joinRequestRefPayload = z.object({ join_request_id: uuid });
/** `facts_sync`, `sweep`, `otel_source_discovery`, `retention_enforce`, `seat_sync`, `platform_rollup`, `join_request_expiry`, `cost_allocation`, `budget_check`. */
export const emptyPayload = z.object({});

export type RepoSyncPayload = z.infer<typeof repoSyncPayload>;
export type GithubBackfillPayload = z.infer<typeof githubBackfillPayload>;
export type DeliveryRef = z.infer<typeof deliveryRefPayload>;
export type LandedScanPayload = z.infer<typeof landedScanPayload>;
export type AttributionFactPayload = z.infer<typeof attributionFactPayload>;
export type NoteArrivedPayload = z.infer<typeof noteArrivedPayload>;
export type CommentAttributionPayload = z.infer<typeof commentAttributionPayload>;
export type ProductionMarkPayload = z.infer<typeof productionMarkPayload>;
export type IdentitySyncPayload = z.infer<typeof identitySyncPayload>;
export type ReconcileSyncPayload = z.infer<typeof reconcileSyncPayload>;
export type ReconcileMergePayload = z.infer<typeof reconcileMergePayload>;
export type PrSnapshotPayload = z.infer<typeof prSnapshotPayload>;
export type PrFinalPayload = z.infer<typeof prFinalPayload>;
export type OtelQuarantineReplayPayload = z.infer<typeof otelQuarantineReplayPayload>;
export type PersonErasurePayload = z.infer<typeof personErasurePayload>;
export type PrAttributionRenderPayload = z.infer<typeof prAttributionRenderPayload>;
export type OrgRemapPayload = z.infer<typeof orgRemapPayload>;
export type JoinRequestRef = z.infer<typeof joinRequestRefPayload>;

/** One constructor per job kind; the payload property names stay snake_case (09 section 5.0). */
export const newJob = {
  repoSync: (repo_id: Uuid): NewJob => ({
    kind: "repo_sync",
    payload: { repo_id },
    dedupe_key: `repo_sync:${repo_id}`,
  }),
  githubBackfill: (repo_id: Uuid, since: Date): NewJob => ({
    kind: "github_backfill",
    payload: { repo_id, since: since.toISOString() },
    dedupe_key: `backfill:${repo_id}`,
  }),
  pushRecord: (delivery_id: string): NewJob => ({
    kind: "push_record",
    payload: { delivery_id },
    dedupe_key: `delivery:${delivery_id}`,
  }),
  landedScan: (repo_id: Uuid, before_sha: string, after_sha: string, push_id: Uuid | null): NewJob => ({
    kind: "landed_scan",
    payload: { repo_id, before_sha, after_sha, push_id },
    dedupe_key: `landed:${repo_id}:${after_sha}`,
  }),
  attributionFact: (repo_id: Uuid, commit_sha: string): NewJob => ({
    kind: "attribution_fact",
    payload: { repo_id, commit_sha },
    dedupe_key: `attr:${repo_id}:${commit_sha}`,
  }),
  noteArrived: (commit_sha: string): NewJob => ({
    kind: "note_arrived",
    payload: { commit_sha },
    dedupe_key: `note:${commit_sha}`,
  }),
  prUpsert: (delivery_id: string): NewJob => ({
    kind: "pr_upsert",
    payload: { delivery_id },
    dedupe_key: `delivery:${delivery_id}`,
  }),
  reviewUpsert: (delivery_id: string): NewJob => ({
    kind: "review_upsert",
    payload: { delivery_id },
    dedupe_key: `delivery:${delivery_id}`,
  }),
  reviewCommentUpsert: (delivery_id: string): NewJob => ({
    kind: "review_comment_upsert",
    payload: { delivery_id },
    dedupe_key: `delivery:${delivery_id}`,
  }),
  commentAttribution: (comment_id: number): NewJob => ({
    kind: "comment_attribution",
    payload: { comment_id },
    dedupe_key: `cattr:${String(comment_id)}`,
  }),
  checkUpsert: (delivery_id: string): NewJob => ({
    kind: "check_upsert",
    payload: { delivery_id },
    dedupe_key: `delivery:${delivery_id}`,
  }),
  deploymentUpsert: (delivery_id: string): NewJob => ({
    kind: "deployment_upsert",
    payload: { delivery_id },
    dedupe_key: `delivery:${delivery_id}`,
  }),
  productionMark: (repo_id: Uuid, deployment_id: Uuid): NewJob => ({
    kind: "production_mark",
    payload: { repo_id, deployment_id },
    dedupe_key: `prod:${deployment_id}`,
  }),
  identitySync: (scope: IdentitySyncPayload["scope"]): NewJob => ({
    kind: "identity_sync",
    payload: { scope },
    dedupe_key: `identity:${scope}`,
  }),
  reconcileSync: (pr_id: Uuid, previous_head_sha: string, head_sha: string): NewJob => ({
    kind: "reconcile_sync",
    payload: { pr_id, previous_head_sha, head_sha },
    dedupe_key: `rsync:${pr_id}:${head_sha}`,
  }),
  reconcileMerge: (pr_id: Uuid): NewJob => ({
    kind: "reconcile_merge",
    payload: { pr_id },
    dedupe_key: `rmerge:${pr_id}`,
  }),
  prSnapshot: (pr_id: Uuid, head_sha: string): NewJob => ({
    kind: "pr_snapshot",
    payload: { pr_id, head_sha },
    dedupe_key: `snap:${pr_id}:${head_sha}`,
  }),
  prFinal: (pr_id: Uuid): NewJob => ({ kind: "pr_final", payload: { pr_id }, dedupe_key: `final:${pr_id}` }),
  factsSync: (): NewJob => ({ kind: "facts_sync", payload: {}, dedupe_key: "facts_sync" }),
  sweep: (): NewJob => ({ kind: "sweep", payload: {}, dedupe_key: "sweep" }),
  otelQuarantineReplay: (service_name: string): NewJob => ({
    kind: "otel_quarantine_replay",
    payload: { service_name },
    dedupe_key: `oqr:${service_name}`,
  }),
  otelSourceDiscovery: (): NewJob => ({ kind: "otel_source_discovery", payload: {}, dedupe_key: "osd" }),
  personErasure: (erasure_request_id: Uuid): NewJob => ({
    kind: "person_erasure",
    payload: { erasure_request_id },
    dedupe_key: `erase:${erasure_request_id}`,
  }),
  retentionEnforce: (): NewJob => ({ kind: "retention_enforce", payload: {}, dedupe_key: "retention" }),
  prAttributionRender: (pr_id: Uuid, head_sha: string): NewJob => ({
    kind: "pr_attribution_render",
    payload: { pr_id, head_sha },
    dedupe_key: `pra:${pr_id}:${head_sha}`,
  }),
  seatSync: (): NewJob => ({ kind: "seat_sync", payload: {}, dedupe_key: "seat_sync" }),
  orgRemap: (installation_id: Uuid, to_org: Uuid): NewJob => ({
    kind: "org_remap",
    payload: { installation_id, to_org },
    dedupe_key: `remap:${installation_id}`,
  }),
  platformRollup: (): NewJob => ({ kind: "platform_rollup", payload: {}, dedupe_key: "platform_rollup" }),
  pendingRelease: (join_request_id: Uuid): NewJob => ({
    kind: "pending_release",
    payload: { join_request_id },
    dedupe_key: `prel:${join_request_id}`,
  }),
  pendingPurge: (join_request_id: Uuid): NewJob => ({
    kind: "pending_purge",
    payload: { join_request_id },
    dedupe_key: `ppur:${join_request_id}`,
  }),
  /** The org is the job's `org_id`; the payload is empty. */
  joinRequestExpiry: (org_id: Uuid): NewJob => ({
    kind: "join_request_expiry",
    payload: {},
    dedupe_key: `jrexp:${org_id}`,
  }),
  costAllocation: (org_id: Uuid): NewJob => ({
    kind: "cost_allocation",
    payload: {},
    dedupe_key: `costalloc:${org_id}`,
  }),
  budgetCheck: (org_id: Uuid): NewJob => ({
    kind: "budget_check",
    payload: {},
    dedupe_key: `budgetchk:${org_id}`,
  }),
};

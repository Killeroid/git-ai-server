// Registers every job kind (09 section 6.2, 10 G40). Owners keep their file's `export const handler`; the
// registry only lists them, one registration line per kind (09 section 10 A4).
import type { JobHandler } from "./types.js";
import { handler as repoSync } from "./repo_sync.js";
import { handler as githubBackfill } from "./github_backfill.js";
import { handler as pushRecord } from "./push_record.js";
import { handler as landedScan } from "./landed_scan.js";
import { handler as attributionFact } from "./attribution_fact.js";
import { handler as noteArrived } from "./note_arrived.js";
import { handler as prUpsert } from "./pr_upsert.js";
import { handler as reviewUpsert } from "./review_upsert.js";
import { handler as reviewCommentUpsert } from "./review_comment_upsert.js";
import { handler as commentAttribution } from "./comment_attribution.js";
import { handler as checkUpsert } from "./check_upsert.js";
import { handler as deploymentUpsert } from "./deployment_upsert.js";
import { handler as productionMark } from "./production_mark.js";
import { handler as identitySync } from "./identity_sync.js";
import { handler as reconcileSync } from "./reconcile_sync.js";
import { handler as reconcileMerge } from "./reconcile_merge.js";
import { handler as prSnapshot } from "./pr_snapshot.js";
import { handler as prFinal } from "./pr_final.js";
import { handler as factsSync } from "./facts_sync.js";
import { handler as sweep } from "./sweep.js";
import { handler as otelQuarantineReplay } from "./otel_quarantine_replay.js";
import { handler as otelSourceDiscovery } from "./otel_source_discovery.js";
import { handler as personErasure } from "./person_erasure.js";
import { handler as retentionEnforce } from "./retention_enforce.js";
import { handler as prAttributionRender } from "./pr_attribution_render.js";
import { handler as seatSync } from "./seat_sync.js";
import { handler as orgRemap } from "./org_remap.js";
import { handler as platformRollup } from "./platform_rollup.js";
import { handler as pendingRelease } from "./pending_release.js";
import { handler as pendingPurge } from "./pending_purge.js";
import { handler as joinRequestExpiry } from "./join_request_expiry.js";
import { handler as costAllocation } from "./cost_allocation.js";
import { handler as budgetCheck } from "./budget_check.js";

export const registry: readonly JobHandler[] = [
  repoSync,
  githubBackfill,
  pushRecord,
  landedScan,
  attributionFact,
  noteArrived,
  prUpsert,
  reviewUpsert,
  reviewCommentUpsert,
  commentAttribution,
  checkUpsert,
  deploymentUpsert,
  productionMark,
  identitySync,
  reconcileSync,
  reconcileMerge,
  prSnapshot,
  prFinal,
  factsSync,
  sweep,
  otelQuarantineReplay,
  otelSourceDiscovery,
  personErasure,
  retentionEnforce,
  prAttributionRender,
  seatSync,
  orgRemap,
  platformRollup,
  pendingRelease,
  pendingPurge,
  joinRequestExpiry,
  costAllocation,
  budgetCheck,
];

# PRV1 hand-off

## Built
Branch `task/PRV1-per-line-privacy`. Owner decision of 2026-12-06 (answer to `docs/questions/T36F1-q1.md`): the all-or-nothing rule of T36F1 applies to the per-line attribution data. Review fixes (orchestrator, items 1 to 6) are included.

- `GET /v1/prs/:id/attribution` (`server/packages/api/src/routes/dashboard.ts`): each line's `session_key`, `agent` and `model` are null unless the PR's authors and the owner of that line's session are visible to the caller (`policy.viewablePeople`, same `authorsVisible` and `ownerVisible` as the cost). A line with no session key, or whose owner is unresolved, is visible only to callers who see everyone (strict reading kept). Org admins and platform roles are unrestricted. `kind` and `line` are always returned. The blob is untouched; the redaction is per request.
- `GET /v1/prs/:id`: `sessions[].session_key`, `agent` and `model` follow the same rule (item 1: the key was returned unredacted before). `can_open_transcript` is unchanged (owner or org admin), so it can be true while `session_key` is null; the web shows no link without a key.
- Setting `privacy.per_line_agent_visible` (boolean, default false) governs BOTH routes (item 2): when true every caller gets key, agent and model on the lines and on `sessions[]`, and no audit row is written for those facts in either route. Cost is not affected. Admin help text says exactly this.
- Audit: exactly one `prs.authors_read` row per request that returns another person's data, covering cost and lines together; `person_ids` are unique and sorted; none when only the caller's own data is shown (item 4).
- Owner lookup (item 3): `ownerFromAuthor` is replaced by `ownersFromEmails`, one batched `IN` query for all unresolved sessions (was one query per session). The attribution route skips the owner lookup (the ClickHouse query and the emails query) when there is no cost block and the lines are shown to this caller anyway (the caller sees everyone, or the setting is on). Consequence: for such a request the audit row lists the PR's authors but not session owners who are not authors (the owners were not read). The summary route always needs the owners (`can_open_transcript`).
- Registration-style edits in files owned by others (settings registry), single entries: `server/packages/core/src/settings.ts` (default), `server/packages/api/src/routes/admin.ts` (`SETTING_SCHEMAS`), `web/src/components/admin/Settings.tsx` (one toggle). Web type edits needed by the nullable key: `web/src/lib/metrics.ts` (`PrDetail.sessions[].session_key` nullable) and `web/src/components/dashboard/PrPages.tsx` (no link or key for a null key; list key fallback). `settings.test.ts` (key count 20 to 21, default) and `admin.test.ts` (valid and invalid value) got the matching expectation.
- Web `AttributionDiff.tsx`: an AI run with null agent and model shows "Agent and model: not shown"; hover title "not shown, not shown".

UX oddity (kept on purpose, owner reading): a member's own session on someone else's PR is hidden from that member too, because the PR's authors are not visible to them. An org admin can turn the setting on to reveal it.

## Tested how
`STACK_ID=prv1`, Node 22.23.5.
- `server/packages/api/test/t36_dashboard.int.test.ts`, describe "per-line attribution privacy (PRV1 ...)" (13 tests): member own vs other (twice); per-line mix; exactly one sorted unique audit row per request with cost and lines together (N requests give N rows); one row for lines alone and none for own or hidden data; platform superuser and analyst see values; manager with `per_person_views` off and on; cost visible while a line is hidden; setting on reveals both routes with no audit row, off hides again; summary `sessions[]` rule and its audit row; unresolved owner; no N+1 (12 sessions, exactly one `person_emails` query, counted on `pg.Client.prototype.query`; it was 12 before the batch); owner lookup skipped (ClickHouse query count 0 or 1); org scoping with A on and B off and the reverse.
- Existing assertions changed for this decision only: `returns_the_summary_funnel_coverage_and_sessions_of_a_merged_pr` and `hides_agent_and_model_of_sessions_on_the_pr_summary_for_others` now expect a hidden session's `session_key` to be null (item 1 reverses T36F1's "session_key stays").
- `web/src/components/dashboard/attribution-diff.test.tsx` (3 tests, including a hidden line with no agent or model text next to a visible one).
- The new tests were run against the unfixed code first: 7 failed for the intended reasons (summary key, audit, setting on the summary, query counts), then passed after the fix.

## Deviations
1. Ownership: the task listed no owned files; `/tmp/PRV1.owned` lists the files above (now also `web/src/lib/metrics.ts` and `web/src/components/dashboard/PrPages.tsx`), plus `docs/handoffs/PRV1.md` and `docs/questions/PRV1-q`.
2. The per-line rule also requires the PR's authors to be visible (stricter reading, as the cost). Recorded as `docs/questions/PRV1-q1.md`.

## Contract gaps and questions
- `docs/questions/PRV1-q1.md`: 09 section 4.4 and G40 item 5 (line fields), TS30 item 4 (the "unchanged pending T36F1-q1" sentence) and the settings list (G36 item 14, new key `privacy.per_line_agent_visible`) need an amendment: line `session_key`, `agent`, `model` are nullable by caller. 07 and SPECS settings tables (PLT-019) mention the key list; planning side.

## Follow-ups
- T37: `PrAttributionResponse` line fields are already typed nullable in `AttributionDiff`; any other consumer of the lines must treat the three as nullable.
- T40: the settings page copy for the new toggle is in `Settings.tsx`; no other admin change.

## Evidence
Commit under test `cfdd5a30f4ac90d78bc0985a00afaf7db2ee083d` (a later commit changes only this file). `STACK_ID=prv1`.

`STACK_ID=prv1 GATE_INTEGRATION=1 bash docs/agent-gates.sh PRV1 /tmp/PRV1.owned`:
```
 Test Files  56 passed (56)
      Tests  481 passed | 2 skipped (483)
 Test Files  14 passed (14)
      Tests  50 passed (50)
 Test Files  61 passed (61)
      Tests  1407 passed | 3 skipped (1410)
== GATE PASS for PRV1 at cfdd5a30f4ac90d78bc0985a00afaf7db2ee083d ==
```
The gate needed 4 runs on this commit because the host was saturated (load average 17 to 21 from parallel agents). The earlier runs failed only on timeouts in code this task does not touch, one per run, each different: `t19_otlp_proxy` `personal_token_expired_and_org_override` (30 s timeout; passes alone, 26 of 26), `fetch-proxy.test.ts` (twice, a 20 s subprocess timeout; passes alone), and `reconcile.int.test.ts` "a lost push delivery" (30 s timeout). The fourth run passed in full. No test was changed, skipped or loosened for this.

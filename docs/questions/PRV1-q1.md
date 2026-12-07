# PRV1 question 1: 09 amendment for the per-line attribution rule and `privacy.per_line_agent_visible`

No contract was changed by the build. This records what the orchestrator needs to amend.

## Problem
The owner decision of 2026-12-06 answers `docs/questions/T36F1-q1.md` with option 2 (redact per line), controlled by a new org setting. 09 still says (section 4.4, G40 item 5, TS30 item 4) that the per-line `agent`, `model` and `session_key` of `GET /v1/prs/{id}/attribution` are unchanged and plain values.

## What was built (for the amendment)
- `PrAttribution.files[].lines[].session_key`, `agent` and `model` are nullable by caller. A line's three values are returned only when every author of the PR and the owner of the line's session are visible to the caller (`policy.viewablePeople`, same rule as the cost, T36F1); org admins and platform roles see everything. A line whose session owner is unresolved, or with no session key, is visible only to callers who see everyone. `kind` is always returned.
- The same rule applies to `sessions[].session_key`, `agent` and `model` of `GET /v1/prs/{id}` (all three nullable by caller); `can_open_transcript` is unchanged.
- New org setting `privacy.per_line_agent_visible` (boolean, default false): `true` returns the values to every caller of the org, on both routes. Registered in the core settings defaults (21 keys now) and `validateSetting` (boolean).
- Reads of other people's lines are audited as `prs.authors_read` (one row per request, together with any cost read). With the setting on, no audit row is written for the lines.

## Options
Decided by the owner; none open. One reading to confirm: the per-line rule also requires the PR's authors to be visible (as the cost does), not only the line's session owner. The build uses the stricter reading.

## Answer
(unanswered)

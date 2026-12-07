# PRV2 question 1: contract additions and the places the reason step leaves open

PRV2 implements the owner decision of 2026-12-06 (audited reason step for admin access to person-level data, on by default). It adds names to 09; the orchestrator writes the amendment. Nothing below blocks the task; each item records what was built and what a different answer would change.

## Question

### Contract additions that need a 09 section 10 amendment
1. **Setting** `privacy.admin_access_requires_reason` (boolean, default `true`, org scope, lockable by a platform admin like any key). Validated in `validateSetting` (`routes/admin.ts`), listed in `settings.KNOWN_KEYS`, shown on the admin settings page.
2. **Table** `person_access_windows` (migration `5101_person_access_windows.sql`): `id`, `org_id`, `actor_person_id`, `reason` (10 to 500 characters), `person_ids uuid[] NULL` (NULL means everyone in the org), `starts_at`, `ends_at`, `ended_at`, standard timestamps, RLS `org_isolation`.
3. **Routes** (`errorShape: "api"`, web session, org admin or platform superuser or analyst acting in the org; others get 403 `forbidden`):
   - `POST /v1/admin/person-access` body `{reason, duration_minutes?, person_ids?}`, 201 `{id, reason, person_ids, starts_at, ends_at}`; 400 when `person_ids` are not all members of the org; a replay of the same reason and people while a window that lasts at least as long is open returns that window and writes no second audit row.
   - `GET /v1/admin/person-access` returns `{required, items: [window]}` (the caller's active windows).
   - `DELETE /v1/admin/person-access/{id}` ends the caller's own window (204; 404 for another person's or an unknown id; ending a closed window is a 204 no-op).
4. **Error code** 403 `person_access_reason_required` (api shape), returned instead of `per_person_disabled` or `forbidden` by: `GET /v1/coverage` (scope person) and `GET /v1/clients?person_id=`, `GET /v1/export/{dataset}.csv`, `GET /v1/sessions/{key}/transcript`, and `POST /v1/cube/load` when Cube refuses a person-level query of an actor who has no window.
5. **Audit actions** `person_access.granted` (target: window id; details `reason`, `person_ids`, `duration_minutes`, `starts_at`, `ends_at`, `via`) and `person_access.ended`.
6. **Policy** (`@gitai/core`): `OrgCtx.person_access?: {required, all, person_ids}` set by `resolveWeb` and `resolveCli` for an org admin and for a platform superuser or analyst; `policy.viewablePeople` returns `only [self, ...window people]` for them without an all-people window while the setting is on; `policy.canReadTranscript` needs a covering window for an admin; new `policy.reasonRequired`, `reasonRequiredError`, `denial`, `canOpenTranscript`, `transcriptDenial`; `personAccess.forActor` and `personAccess.activeWindows`.
7. **Docs touched** (for the orchestrator): D63 item 5 and D22, D41 amendment text; 09 section 4.2 route table, 5.2 policy, 5.1 settings, 3.2 tables; SPECS PRV-005 and ORG-010 criteria ("always see person-level data" becomes "within an access window while the setting is on").

### Open points
- **Cube and windows for named people.** Cube's `queryRewrite` only knows "everyone" (`viewable_person_ids: null`), own rows, or a manager's list (`per_person_views` and role `manager`). An admin with a window for named people is therefore restricted to own rows in Cube, and only an all-people window opens person-level members and the transcript cube. `deploy/cube/cube.js` is unchanged. Default kept. A different answer (honour named windows in Cube) needs a new guard in `cube.js` and a `window_person_ids` claim.
- **Soft-hiding routes.** `GET /v1/prs`, `/v1/prs/{id}` and `/attribution` (authors, cost) and `GET /v1/budgets/status` (person rows) already hide what a caller may not see instead of refusing, so an admin without a window gets nulls and fewer rows, not the 403 and the dialog. Default kept (they are mixed team and person routes). The web has no button that opens a window on its own; the dialog appears on the first 403. A different answer adds an "Access windows" panel to the admin settings page, or a Nav action.
- **Erasure:** `person_erasure` removes the erased person's windows and their id from named-people windows. `audit_log` rows keep the opaque id (T41 does not scrub audit rows; the person row is pseudonymised). A different answer scrubs `person_access.*` details in T41's job.
- **Changing the setting** needs an all-people window, and an org key cannot change it (item 3 of the amendment should say so).
- **Not gated:** `GET /v1/admin/people` and the identity queue (directory data: names, emails, roles), `GET /v1/admin/audit-log`, CLI `GET /worker/cas` (per-item `forbidden` as before; the CLI has no dialog).
- **Turning the setting off** is an org admin action, audit-logged as `settings.privacy.admin_access_requires_reason`; a platform admin can lock it on for the deployment (`PUT /v1/platform/settings`).
- **Missing context fails open.** An `OrgCtx` built outside the resolvers (only tests do this) has no `person_access` and is not subject to the step. Every production principal comes from `resolveWeb` or `resolveCli`.

## Answer

(The orchestrator fills this in with the amendment.)

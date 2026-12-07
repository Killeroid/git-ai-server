# T48 — Onboarding without directory sync: email codes, invites, domains, join requests, held uploads, email

> Incorporates 09 §10 amendments: A1, A4, A5, A6, G34, G35, G36, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M7 |
| Wave | 13 |
| Size | L |
| Depends on | T10, T12, T13, T14, T16, T17, T19, T40 |
| Blocks | I5 |
| Implements | IDN-045, IDN-046, IDN-047, ORG-017, ORG-018 (partly: the notices and the admin side), ORG-019, ORG-020 (partly: the waiting page's data), ORG-021 (partly: `pending::hold` and the quota), ORG-022, ORG-023, ORG-024 |
| Branch | `task/T48-onboarding` |

**Goal:** orgs and companies without a directory connection can onboard people (D64): sign-in by emailed one-time code, invites by email, CSV and API, allowed email domains with admin approval, uploads from people awaiting approval held and then released or deleted, manual teams, and the email sender everything uses.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/core exec vitest run src/email.test.ts test/t48_pending.int.test.ts`, `pnpm --filter @gitai/api exec vitest run test/t48_auth_email.int.test.ts test/t48_directory_admin.int.test.ts`, `pnpm --filter @gitai/worker exec vitest run test/t48_pending.int.test.ts`, `task test:e2e -- -k T48` and `pnpm -C web test:e2e tests/T48` pass.

## Read first
- SPECS.md §4.2 IDN-042 to IDN-047, §4.5 ORG-016 to ORG-025, §21 (RET-008).
- 09 §10 G35 (all items), G36 (items 5, 8, 10, 12, 13, 14, 18, 19), G34, A5; 09 §4.1, §5.1, §6.2.
- 02 D64, D52 (raw archive and replay).
- T10, T12, T15 (replay core), T19 (OTLP forwarder), T40 "Interfaces you provide".

## Context
- People awaiting approval are `{ kind: "pending" }` principals (T12, `Extract<Principal, { kind: "pending" }>`, 09 §5.9). They can sign in, log in the CLI and upload; they can't read anything.
- Holding reuses the `raw/` archive (D52): held batches are normal `raw_batches` rows with `held_for_person_id` and `held_until`, stored under `raw/pending/{person_id}/…`, and released by the worker calling T15's internal route `POST /internal/held-batches/{batch_id}/release` once per batch, which replays it through the normal ingest code in the api (09 §10 G36 item 10).
- This task runs in wave 13, after T40 (09 §10 G36 item 19).
- Email is SMTP through `nodemailer` (09 §1, §10 A7); tests read Mailpit's API.

## You own
- `server/packages/core/src/email.ts`, `server/packages/core/src/pending.ts` (replace T03's placeholders; keep the exported names and signatures, 09 §10 A5)
- `server/packages/api/src/routes/auth_email.ts`, `server/packages/api/src/routes/directory_admin.ts` (replace T08's stubs; keep `routes` and `onStartup` exported)
- `server/packages/worker/src/jobs/pending_release.ts`, `pending_purge.ts`, `join_request_expiry.ts` (each exports `handler: JobHandler`)
- `web/src/app/o/[slug]/admin/members/**`, `web/src/app/o/[slug]/admin/join-requests/**`, `web/src/app/o/[slug]/admin/sign-in/**`, and `web/src/components/auth/EmailCodeForm.tsx` (the email-code form used by T13's `/login`; replace T13's placeholder, 09 §10 G36 item 18)
- `tests/e2e/test_T48_*.py`, `web/tests/T48-*.spec.ts`, `server/packages/core/src/email.test.ts`, `server/packages/core/test/t48_pending.int.test.ts`, `server/packages/api/test/t48_*.int.test.ts`, `server/packages/worker/test/t48_*.int.test.ts`

## Interfaces you provide
- Routes in 09 §10 G35 items 4 (email codes), 5, 6, 11 and `PATCH /v1/admin/org {email_code_enabled?, email_code_for_admins?}`; error shape 09 §4.1; every write audit-logged. The invite routes are `POST /v1/admin/invites` and `POST /v1/admin/invites/import` (09 §10 G36 item 13; `/v1/admin/people` is T40's), membership removal is `DELETE /v1/admin/memberships/{person_id}` (any admin of that org; it creates an org-scoped `leaver` request that removes the membership, team and team-manager rows in that org and revokes credentials only when no membership remains; 09 §10 G39 item 9), and manual seats are `PUT /v1/admin/seats/{product}` `{person_ids}` (G36 item 12). The full list is in 09 §4.2 under `routes/directory_admin.rs`.
- `email.send(to: string, subject: string, text: string): Promise<void>` and `email.configured(): boolean` (throws `AppError` on failure; `@gitai/core`).
- `pending.hold(tx: Tx, person_id: Uuid, org_id: Uuid, kind: RawKind, bytes: Buffer, content_type: string, content_encoding: string | null): Promise<Uuid>` (throws `AppError` `too_many_requests` (429) above the quota and `AppError` 403 `pending_approval` when holding is off; same codes as the Rust `TooManyRequests` and `Forbidden("pending_approval")`).
- Jobs (09 §6.2, §10 G36 item 5; T05 creates the stubs): `pending_release {join_request_id}` (dedupe `prel:{join_request_id}`), `pending_purge {join_request_id}` (dedupe `ppur:{join_request_id}`), `join_request_expiry {}` (dedupe `jrexp:{org_id}`, hourly, per org).

## Interfaces you consume
- T10 sign-in (creates join requests; calls `email.send`), T12 pending principal, T15's internal route `POST /internal/held-batches/{batch_id}/release` (T15, module `routes/raw_replay.ts`; service key with scope `ingest:replay`; in-cluster only, never routed by the ingress), which replays a held batch (OTLP through T19's forwarder) and deletes it (09 §10 G36 item 10), T03 `settings`, `crypto`, T40 admin layout.

## Steps
1. Tests first.
2. `email.ts` (`nodemailer` SMTP transport from `SMTP_URL`, STARTTLS, 10 s timeout; templates as plain text).
3. Email codes: request (rate limits per email and per IP, always 202), verify (attempts, expiry, single use), refusal for admins (IDN-046).
4. `pending.ts`: quota (sum of `size_bytes` for the person's held batches), archive, row.
5. Directory admin routes: invites, CSV import (a small RFC 4180 parser, no new dependency (09 §10.8 TS7); more than 5,000 rows → 400), membership removal, email domains (409 if taken), join requests list/approve/reject, manual teams.
6. Jobs: release (call T15's internal release route for each held batch in `received_at` order with the worker's service key; the route deletes each batch after it succeeds, so a retry resumes), purge, expiry.
7. Pages: members (invite, CSV upload with per-row results), join requests (approve with role and teams, reject with reason), sign-in methods (toggles; disabled with an explanation when email isn't configured).

## Rules and edge cases
- Never reveal whether an email exists: `/auth/email-code/request` always returns 202.
- Codes and their hashes never appear in logs.
- A person approved into one org whose held data was uploaded while pending for that org gets it released there; held data is always tied to the request's org.
- Approval after expiry is still allowed (the person joins) but nothing is released; the response says so.

## Tests to write
| Test | Command | Expected |
|---|---|---|
| `code_rate_limits` (IDN-045) | `pnpm --filter @gitai/api exec vitest run test/t48_auth_email.int.test.ts` | 6th request per email per hour → 429; 21st per IP → 429 |
| `code_single_use_and_expiry` (IDN-045) | same | reuse, expiry and 6th attempt → `code_invalid` |
| `admin_code_refused` (IDN-046) | same | no email, discover offers only OIDC |
| `csv_all_or_nothing` (ORG-017) | `pnpm --filter @gitai/api exec vitest run test/t48_directory_admin.int.test.ts` | one bad row → nothing written |
| `domain_unique` (ORG-018) | same | 409 |
| `hold_quota` (ORG-021) | `pnpm --filter @gitai/core exec vitest run test/t48_pending.int.test.ts` | 429 above the quota; 403 with holding off |
| `release_replays_in_order_and_is_idempotent` (ORG-022) | `pnpm --filter @gitai/worker exec vitest run test/t48_pending.int.test.ts` | rows ingested once; blobs removed |
| `purge_and_expiry` (ORG-023) | same | blobs removed; audit counts |
| `test_T48_join_flow` (ORG-018 to ORG-022) | e2e | the I5 join-request flow on a single test |
| `manual_teams` (ORG-024) | `pnpm --filter @gitai/api exec vitest run test/t48_directory_admin.int.test.ts` | create team T under P, set members, rename; delete a team with sub-teams → 409; the directory sync leaves `manual` teams and members unchanged |
| `email_notices` (IDN-047) | e2e with Mailpit | a join request emails each org admin; a decision emails the requester with the hold period; with `SMTP_URL` unset, enabling email codes → 409 `email_not_configured` |
| `approve_expired_releases_nothing` (ORG-022) | e2e | approve a request after `join_request_expiry` ran → membership added, response says nothing was released, nothing under `raw/pending/{person}` |
| `manual_seats` | e2e | `PUT /v1/admin/seats/claude_code {person_ids}` writes `manual` `seat_assignments` rows for the org (09 §10 G36 item 12) |
| `T48-members.spec.ts` | Playwright | invite, CSV upload results, approve and reject |

## Definition of done
- [ ] All tests above exist and pass, with the commands in "Done when".
- [ ] 09 §9 checks pass.
- [ ] Hand-off notes filled in; PR description lists the Implements IDs and the PR's Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
- OIDC sign-in and the provider registry (T10, T47). Entra directory sync (T10). Platform pages (T47).

## Hand-off notes
- Record the email templates' text for the pilot checklist.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- Test layout: 09 §8.1 puts database-backed tests in `test/*.int.test.ts`. `pending.hold` (quota query and archive) and the email-code store need Postgres and the blob store, so those tests are integration tests; `email.send` and `email.configured` (transport mocked, no network) are unit tests in `src/email.test.ts`. Test case names and requirement IDs are unchanged.
- The rows in "Tests to write" that say "same" in the Command column meant the command on the row above. They now name their file explicitly: `code_single_use_and_expiry` and `admin_code_refused` use `test/t48_auth_email.int.test.ts`; `domain_unique` and `manual_teams` use `test/t48_directory_admin.int.test.ts`; `purge_and_expiry` uses `test/t48_pending.int.test.ts` in `@gitai/worker`.
- `kind: RawKind` in `pending.hold` is the `RawKind` string-literal union in `@gitai/core` (09 §5.1); T48 adds nothing to it.

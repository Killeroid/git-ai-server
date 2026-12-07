# T14 — Notes upload/read, versioning, precedence, parsing, `note_arrived`

> Incorporates 09 §10 amendments: B2, C1, G5, G26, G34, G35, G36, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M2 |
| Wave | 6 |
| Size | M |
| Depends on | T05, T06, T12 |
| Blocks | T15, T24, T33, T48 |
| Implements | ORG-021 (partly: notes), ORG-005, NOT-001, NOT-002, NOT-003, NOT-004, NOT-005, NOT-006, NOT-007, NOT-008, NOT-009, NOT-010, NOT-012, NOT-013, NOT-014, NOT-015, NOT-016, NOT-017, NOT-019, REC-011 (partly: the precedence rule on upload; T33 writes the server notes), ING-015 (partly: notes uploads update `client_installs`), NFR-007 (partly: notes upload), REC-010 (partly: stores the `server_reconcile` version), NFR-009 (partly: archives notes uploads before acknowledging), CMP-014 (partly: notes retries), CMP-002 (partly: notes responses) |
| Branch | `task/T14-notes-api` |

**Goal:** `POST /worker/notes/upload` and `GET /worker/notes/` behave exactly as the stock CLI expects; every version is kept, the current note is parsed into sessions and ranges, uploads are archived before the 200, and `note_arrived` is enqueued.

**Done when:** every box in "Definition of done" is ticked; in short: `task test:integration` exits 0 including `t14_notes.int.test.ts` (all 8 conformance tests); `task test:e2e -- -k T14` exits 0 (cross-machine `git-ai blame`).

## Goal
The server is the source of truth for git-ai authorship notes (D6). The stock CLI with `notes_backend = http` uploads every note to `POST /worker/notes/upload` and reads notes with `GET /worker/notes/?commits=`. This task implements both endpoints exactly as the client expects, keeps every version of every note, applies the precedence rule for platform-created commits (D9), parses each current note into `note_sessions` and `note_ranges`, archives every upload batch to Blob before acknowledging it (D52), and tells the worker that a note arrived. It also provides the `notes` repository in `@gitai/core`, the read API every other task uses to look up attribution.

## Read first
- `SPECS.md` §5 (requirements NOT-001 to NOT-019), §12 REC-011 (precedence), §6 ING-015 (`client_installs`).
- `reference/notes-backend-spec.md` (whole file) and `05-client-api-contract.md` **§5.1 (where the real client differs from the spec)**, §1.1–1.4, §0 F6, F7.
- `04-data-model.md` §1.2 (notes, note_versions, note_sessions, note_ranges, precedence).
- `09-build-contracts.md` §3.6 (`raw/` keys), §4.1 (CLI routes follow 05), §5.0, §5.1 (`RawArchive`), §5.3 (**`notes` repository in `@gitai/core` — implement exactly**), §5.4 (`parseNote`), §5.9 (`defineRoute`, `rawBody`, the T14 route pattern), §6.1–6.2 (`enqueue`, `wake`, `note_arrived`), §9, **§10 B2, C1**.
- `02-decisions.md` D6, D8, D9, D38, D52.

## Context
**Wire contract (what the stock client actually does):**
- `POST {base}/worker/notes/upload`, body `{"entries":[{"commit_sha":"<hex>","content":"<opaque utf-8>"}]}`. The client sends batches of **50**. `200` body **must** contain both `success_count` and `failure_count` (integers); a missing field is treated as an error.
- The client **retries every non-200, including 400**, with backoff 10, 20, 40, 80, 160 s, max 6 attempts; and if `failure_count > 0` it marks the **whole batch** failed and retries all of it. So: only report failures that are real, and make writes idempotent.
- `GET {base}/worker/notes/?commits=<sha>,<sha>` (always with the trailing slash before `?`), up to **100** SHAs. `200` body must be `{"notes": {…}}`. Unknown SHAs are omitted. `404 {"notes":{}}` and `200 {"notes":{}}` are both accepted for "none found"; **use `200`**. On 401/5xx the client treats it as a cache miss.
- Auth headers: `X-API-Key` and/or `Authorization: Bearer` (both may be present), plus `X-Author-Identity` (percent-encoded), `User-Agent: git-ai/<version>`, `X-Distinct-ID`. Missing/invalid auth → `401 {"error":"…"}`.
- The client sends no repo. Notes are keyed by `(org_id, commit_sha)` (D8).
- Content is opaque: store and return it **byte for byte**. The only size limit is the 64 MB body limit (so any single note up to that size is accepted, which satisfies "at least 8 MB"); a larger body → `413 {"error":"payload too large"}`. Do not fail individual entries for size: a per-entry failure makes the client re-send the whole batch forever.
- SHAs: hex, 4–64 chars. Keys are compared as **exact strings** (notes-backend-spec §4.1: two SHAs that differ only in case are different keys; SPECS NOT-005). Store the SHA exactly as uploaded and look it up exactly as requested. git and the client produce lowercase SHAs, so in practice everything is lowercase.
- Error body for these routes is the 05 shape `{"error": "<message>"}` (not the `/v1` envelope).
- Clients may use `//worker/notes/...`; T08's router normalises double slashes (Fastify `ignoreDuplicateSlashes`).

**Who wrote it:** `Principal` from T12. `note_versions.source` = `server_reconcile` when the principal is a `service` key that has scope `notes:reconcile` (the worker key, used by reconciliation T33); `migration` when it is a `service` key with scope `notes:migrate` (bulk imports, 09 §10 G26); otherwise `client`. Notes developers upload with `git-ai notes migrate` arrive with their own token and are `client`. `uploaded_by_principal = principalId(principal)`, `principal_type` = `user` or `service` (`personal` keys are rejected, they lack `notes:write`).

**Precedence (D9, 04 §1.2):** newest version is current, except: if any `repo_commits` row for this SHA has `created_by_platform = true`, a `client` version must not replace a current `server_reconcile` version. It is still stored as a version.

**Note format:** `authorship/3.0.0` (see `reference/git_ai_standard_v3.0.0.md`). A human-only note has an empty attestation section and `"prompts":{}`; it still counts as a note (D38). Parsing uses `parseNote` from `@gitai/compat` (never re-implement it, 09 §10.8 TS2). A note that fails to parse is still stored and served; it just gets `parse_status='failed'` and no ranges.

**Multiple orgs (09 §10 G34, D63).** Notes are stored under the uploader's home org. Reads (`GET /worker/notes`) return a note when its org is one of the caller's orgs or the commit is in `repo_commits` of one of them, choosing across orgs by D9 precedence (ORG-005). Add migration `1401_note_for_commit.sql` with the security-definer function `note_for_commit(p_org uuid, p_sha text)` owned by the migrate login, used by T24 and the read route for cross-org lookups. Test `test_T14_note_across_orgs` (two orgs).

**Onboarding without directory sync (09 §10 G35, D64).** For a pending principal's upload, call `pending.hold(…, "notes", …)` from `@gitai/core` and return the normal success body instead of ingesting; reads return 404 (ORG-020, ORG-021).

## You own
- `server/packages/api/src/routes/notes.ts` (replace T08 stubs)
- `server/packages/api/src/ingest/notes.ts` (the upload pipeline, reused by T15 replay). If `server/packages/api/src/ingest/index.ts` does not exist yet, create it containing `export * from "./notes.js"; export * from "./metrics.js"; export * from "./logs.js"; export * from "./session_events.js";` (the one place `export *` is allowed, 09 §2) and create **empty stub files** for the three modules you don't own (each containing `export {};` and a comment `// Placeholder. Owned by T16.` or `// Placeholder. Owned by T17.`); if it exists, only add your export line if missing.
- `server/packages/core/src/notes.ts` (09 §5.3)
- `server/packages/api/test/t14_*.int.test.ts` (and `src/**/*.test.ts` unit tests where no database is needed), `tests/e2e/test_T14_*.py`
- `server/migrations/postgres/1401_note_for_commit.sql` (and `1402_note_ranges_idx.sql` if needed, Step 6); regenerate `core/src/db/schema.generated.ts` with `task db:types` if a migration changes the schema (09 §10.8 TS3)
- New fixture files in `tests/fixtures/notes/` (add-only; T06 creates the folder, 09 §10 G5)

## Interfaces you provide
The `notes` repository in `@gitai/core` exactly as 09 §5.3 (`currentNote`, `currentRanges`, `sessions`, `hasNote`), plus:
```ts
export interface NoteSessionRow { session_key: string; agent: string | null; model: string | null;
                                  external_session_id: string | null; human_author: string | null }
/** Reads across the caller's orgs (09 §10 G34 item 6, G36 item 9): for each SHA, `note_for_commit(org, sha)` for every org in `caller_orgs`, choosing by D9 precedence.
 *  Returns sha exactly as stored -> content. */
export function readMany(tx: Tx, caller_orgs: Uuid[], shas: string[]): Promise<Record<string, string>>;
```
Pipeline (`@gitai/api` `ingest/notes.ts`):
```ts
export interface UploadOutcome { success_count: number; failure_count: number; changed_shas: string[] }
export interface PrincipalRef { principal_id: Uuid; principal_type: "user" | "service"; reconcile: boolean }
/** Parses and applies one upload body. `archive=false` is used by replay (T15).
 *  `org` is the uploader's home org (a user) or the key's org; for the bootstrap service key (org null) each entry's org comes from its commit's `repo_commits` row (09 §10 G36 item 7). */
export function ingestNotesBody(stores: Stores, org: Uuid | null, p: PrincipalRef, body: Uint8Array, archive: boolean): Promise<UploadOutcome>;
// Failures are thrown as NotesError (this package's own error class), never returned as values:
export class NotesError extends Error { kind: "bad_request" | "too_large" | "internal"; cause_error?: AppError }
```

## Interfaces you consume
- T08/T12: `allowPending(cliPrincipal)` resolver on both note routes (09 §10 G39 item 1), `requireScope(p, "notes:write" or "notes:read")` (`user` and `pending` principals pass automatically).
- T03: `stores.raw.put(tx, org, "notes", principal_id, body)` (09 §10 G36 item 10). For the bootstrap service key (no org), archive under the repo's org found from the batch's first commit in `repo_commits` (09 §10 G36 item 7, G39 item 7).
- T06: `parseNote(content: string): ParsedNote` from `@gitai/compat` (throws `CompatError("InvalidNote")`).
- T05: `jobs.enqueue`, `jobs.wake` from `@gitai/core`.
- Tables from T04: `notes`, `note_versions`, `note_sessions`, `note_ranges`, `repo_commits`, `client_installs`.

## Steps
1. **Route `POST /worker/notes/upload`** (register both `/worker/notes/upload` and `/worker/notes/upload/` with `defineRoute`, `errorShape: "cli"`, `rawBody: true`; the handler follows the T14 pattern in 09 §5.9):
   1. Resolve the principal with `allowPending(cliPrincipal)(ctx)` (401 on failure, body `{"error":"unauthenticated"}`); `requireScope(p, "notes:write")` → 403 `{"error":"forbidden"}`.
   2. Enforce a body limit of 64 MB on this route (Fastify `bodyLimit: 64 * 1024 * 1024`; Fastify's own default is 1 MiB, so this must be set) → 413 `{"error":"payload too large"}`. How the limit is passed through `defineRoute` is under TypeScript notes.
   3. If the principal's `kind` is `"pending"`, call `pending.hold(tx, person, org, "notes", body, "application/json", null)` and return `200` with the normal counts instead (09 §10 G35 item 8). Otherwise call `ingestNotesBody(stores, org, principalRef, body, true)`; map a thrown `NotesError` of kind `bad_request` → 400, `too_large` → 413, `internal` → 500 (through `AppError`, which the "cli" error shape renders); success → `200 {"success_count": n, "failure_count": m}`.
   4. When `X-Distinct-ID` is present, upsert `client_installs(org_id = the uploader's home org, install_id = X-Distinct-ID, person_id = `personId(principal)`, git_ai_version = <version> from `User-Agent: git-ai/<version>` (NULL if the header has another form), last_notes_at = now, last_seen_at = now)` (SPECS ING-015). Errors here are logged and ignored; they never fail the upload.
2. **`ingestNotesBody`**:
   1. If `archive`: `stores.raw.put(tx, org, "notes", principal_id, body)` inside `db.withOrg` (key `raw/{org_id}/notes/…`, 09 §10 G36 item 10) **before** anything else. If it fails, throw `NotesError` of kind `internal` (→ 500; the client retries).
   2. Parse the bytes as UTF-8 JSON and validate with a zod schema `{ entries: { commit_sha: string; content: string }[] }` (unknown fields ignored; this body holds only strings, so `JSON.parse` loses nothing). Invalid JSON or missing/ill-typed fields → `NotesError` of kind `bad_request`.
   3. Empty `entries` → `{0, 0}`.
   4. For each entry: if `commit_sha` isn't `^[0-9a-fA-F]{4,64}$`, count a failure and continue (log at warn with the index; SPECS NOT-006). Otherwise `apply_entry` (below); on DB error count a failure.
   5. `enqueue` and `wake` happen inside `applyEntry`'s transaction (SPECS NOT-013), so a committed new current version always has its job.
3. **`applyEntry(tx, org, sha, content, principal, archive)`** in one transaction (`db.withOrg`):
   ```sql
   SELECT current_version, content_sha256 FROM notes WHERE org_id=$1 AND commit_sha=$2 FOR UPDATE;
   ```
   - `h = sha256 hex(content)`.
   - If a row exists and `content_sha256 = h` → no-op, success (idempotent re-upload; SPECS NOT-008).
   - **Replay mode only** (`archive = false`, called by T15): also a no-op if **any** existing version of this SHA has `content_sha256 = h`. This stops a replay of an old batch from making superseded content current again. Live uploads (`archive = true`) do not apply this rule: a live upload whose content differs from the current version always creates a new version (SPECS NOT-009).
   - `v = coalesce(max(version), 0) + 1`; insert `note_versions(org_id, commit_sha, version=v, content, content_sha256=h, uploaded_by_principal, principal_type, source, created_at=now)`.
   - Decide current:
     ```sql
     SELECT EXISTS (SELECT 1 FROM repo_commits WHERE commit_sha=$2 AND created_by_platform);  -- any org: run this lookup with db.withPlatform (09 §10 G36 item 9)
     SELECT source FROM note_versions WHERE org_id=$1 AND commit_sha=$2 AND version = (SELECT current_version FROM notes WHERE …);
     ```
     If platform-created AND current source is `server_reconcile` AND new source is `client` or `migration` → keep current; done (success, not "changed"). (`migration` ranks like `client`, D55.)
   - Else upsert `notes(org_id, commit_sha, current_version=v, content, content_sha256=h, parse_status, schema_version, updated_at)` and re-parse:
     - `parseNote(content)`: returns `p` → `parse_status='ok'` (or `'legacy'` if `p.schema_version` doesn't start with `authorship/3.`), `schema_version = p.schema_version`; throws `CompatError` → `'failed'`, `schema_version=NULL` (catch only `CompatError`; anything else propagates).
     - `DELETE FROM note_sessions WHERE org_id=$1 AND commit_sha=$2; DELETE FROM note_ranges WHERE …;` then insert `p.sessions` and `p.ranges` (batch insert with `UNNEST`).
     - Mark the SHA as changed, and in the same transaction call `jobs.enqueue(tx, org, { kind: "note_arrived", payload: { commit_sha: sha }, dedupe_key: "note:" + sha }, now)` and `jobs.wake(tx, org, "note:" + sha, now)` (queue functions take `now`, 09 §10 A2). Fan out (09 §10 G36 item 9): do the same `enqueue` and `wake` for every other org whose `repo_commits` contain the SHA (found with `db.withPlatform`), so repos in other orgs are tracked and woken too.
4. **Route `GET /worker/notes/`** (register both `/worker/notes/` and `/worker/notes`; `defineRoute`, `errorShape: "cli"`):
   1. Resolve the principal with `allowPending(cliPrincipal)`; `requireScope(p, "notes:read")`. A `Pending` principal gets `200 {"notes":{}}` (nothing found, as for a commit with no note; 09 §10 G35 item 7).
   2. Missing `commits` parameter → `400 {"error":"missing commits parameter"}`. Empty value → `200 {"notes":{}}`.
   3. Split on `,`; drop empty items; any item not hex 4–64 → `400 {"error":"invalid sha: <value>"}`; more than 1000 items → `400`. (The client sends ≤ 100.)
   4. `readMany` with the SHAs exactly as requested; return `200 {"notes": {...}}` keyed by those strings (empty map if none). 05 and notes-backend-spec §9 accept `200` or `404` for "none found"; this server uses `200`.
5. **`notes` repository** functions (09 §5.3): `currentNote`, `currentRanges` (`null` if no `notes` row; `[]` when the note exists but has no ranges or failed to parse — log parse failures), `sessions`, `hasNote` (`note_for_commit(org, sha) IS NOT NULL`, 09 §10 G36 item 9), `readMany`.
6. Add an index if T04 didn't: check `\d note_ranges` for `(org_id, commit_sha, file_path)`; if missing, add migration `server/migrations/postgres/1402_note_ranges_idx.sql` (`1401` is `note_for_commit`) with `CREATE INDEX IF NOT EXISTS …`.

## Rules and edge cases
- Never parse or rewrite `content` for storage; the stored and returned string is exactly what was uploaded.
- Duplicate SHAs within one batch: apply in order; the second identical one is a no-op.
- A failed parse is not an upload failure (the note is still stored; `success_count` includes it).
- Don't log note content. Log SHA and sizes only.
- The endpoint must answer a 50-entry batch of 10 KB notes in < 500 ms on the dev stack (measure in an opt-in benchmark test, `it.skipIf(process.env.BENCH !== "1")`, and report the number).

## Tests to write
Name each test as below and put the SPECS ID it proves in a comment above it.

Integration (`server/packages/api/test/t14_notes.int.test.ts`; each name below is the vitest test title), against the compose Postgres and Azurite:
1. `conformance_1_upload_counts` (NOT-001): upload 2 entries → `200 {"success_count":2,"failure_count":0}`.
2. `conformance_2_roundtrip_bytes` (NOT-004): upload content with unicode, `\r\n` and trailing spaces; GET returns it byte-identical.
3. `conformance_3_unknown` (NOT-002): GET unknown SHA → `200 {"notes":{}}`.
4. `conformance_4_mixed` (NOT-002): GET known+unknown → only the known key.
5. `conformance_5_overwrite` (NOT-009): upload A then B for the same SHA → GET returns B; `note_versions` has versions 1 and 2.
6. `conformance_6_malformed` (NOT-006): body `not json` → `400` with a JSON `error` field.
7. `conformance_7_paths` (NOT-003): `/worker/notes/upload/`, `/worker/notes`, `//worker/notes/?commits=…` all work.
8. `conformance_8_unknown_path` (NOT-003): `/worker/notes/nope` → 404.
9. `replay_no_new_version` (NOT-008, NOT-014): upload the same body twice → one version; `raw_batches` has two rows (archive always happens).
10. `old_content_resend_live` (NOT-009): live upload A, B, then A again → 3 versions, current = A (version 3).
10a. `old_content_replay_mode` (NOT-008): live upload A then B; call `ingestNotesBody` with the A batch and `archive=false` → still 2 versions, current = B.
10b. `sha_case_sensitive` (NOT-005): upload content X for `abcd1234` and Y for `ABCD1234` → two `notes` rows; reading each returns its own content.
10c. `large_note_accepted` (NOT-007): one entry with 8 MB of content → 200 `{"success_count":1,"failure_count":0}` and it reads back intact; a 65 MB body → 413 with a JSON `error` field.
10d. `source_from_principal` (NOT-010): upload with the worker service key (scope `notes:reconcile`) → `source='server_reconcile'`, `principal_type='service'`; with a user bearer → `source='client'`, `principal_type='user'`.
10e. `client_installs_updated` (ING-015): upload with `X-Distinct-ID: D` and `User-Agent: git-ai/1.7.6` as alice → `client_installs` row D has `git_ai_version='1.7.6'`, alice's `person_id` and a fresh `last_notes_at`.
11. `platform_precedence` (REC-011): insert `repo_commits(created_by_platform=true)` for SHA S; upload version from the worker key (scope `notes:reconcile`) → current; then upload a different content with a user bearer → stored as version 2 but current remains version 1.
12. `parse_into_ranges` (NOT-012): upload a fixture note from `tests/fixtures/notes/ai_two_sessions.txt` (create it with T06's fixtures or by running `git-ai` once) → `note_sessions` has 2 rows, `note_ranges` matches the attestation ranges.
13. `human_only_note` (NOT-012, NOT-019): upload a human-only note → `notes.parse_status='ok'`, zero ranges; `notes.currentRanges` returns `[]`; `hasNote` true.
14. `invalid_sha_counts_failure` (NOT-006): entries `[{"commit_sha":"xyz",...}, valid]` → `{"success_count":1,"failure_count":1}`.
15. `note_arrived_enqueued_and_wake` (NOT-013): park a dummy job with `waiting_on='note:<sha>'`; upload → that job is `queued`; a `note_arrived` job exists with dedupe key `note:<sha>`.
16. `auth_required` (NOT-016): no headers → 401 `{"error":…}`; personal key → 403; a service key with only `notes:read` → 403 on upload and 200 on read.
16a. `migration_source` (NOT-010): an admin-created service key with `notes:write` and `notes:migrate` uploads a note → `source='migration'`, `principal_type='service'`; a later bearer upload with different content becomes current (`client`); on a platform-created SHA whose current version is `server_reconcile`, a `notes:migrate` upload is stored but does not become current.
17. `raw_archive_before_ack` (NOT-014): make Blob unavailable (stop Azurite or inject a failing store) → 500, and no `notes` rows written.

17a. `read_after_write` (NOT-015): upload returns 200 → an immediate GET through a second api app instance (same database settings, new `AppState` built by T08's app factory) returns the note.

E2E (`tests/e2e/test_T14_notes.py`):
18. `test_cross_machine_attribution` (NOT-017; M2 acceptance): dev A (isolated HOME, `notes_backend=http`) makes a commit with a `fake_agent` checkpoint and pushes to `bare_remote("acme/alpha")`; wait until the note is on the server; dev B (fresh HOME) clones the remote; `git-ai blame <file>` on B shows the AI session for the agent's lines and `git-ai stats --json` reports `ai_additions > 0`.
20. `test_T14_note_across_orgs` (ORG-005): with T09's `org` fixture, erin (home Acme) uploads a note for a commit in a Globex repo; frank (Globex only) reads it; a member of a third org gets nothing.
21. `test_T14_pending_upload_held` (ORG-021): a pending person's upload returns 200, lands under `raw/pending/{person_id}/` and creates no `notes` row; their read returns `{"notes":{}}`.
19. `test_human_only_commit_has_note` (NOT-012): dev A commits a human-only change → server has a note for that SHA with zero ranges.

## Definition of done
- [ ] All tests listed in "Tests to write" exist with those names and pass.
- [ ] `task test:integration` exits 0, and its output shows `test/t14_notes.int.test.ts` passing with 0 failed.
- [ ] `task test:e2e -- -k T14` exits 0 (4 passed).
- [ ] Every conformance item in `reference/notes-backend-spec.md` §9 has a named test (`conformance_1` … `conformance_8`).
- [ ] After the e2e run: `psql postgres://gitai:gitai@localhost:5432/gitai -c "select parse_status, count(*) from notes group by 1"` shows only `ok` rows.
- [ ] Blob container `raw` holds `raw/{org_id}/notes/YYYY/MM/DD/<id>.json.gz` objects, one per upload (check with the Azurite explorer or `az storage blob list --connection-string "$BLOB_CONNECTION_STRING" -c raw --prefix raw/<org_id>/notes/`).
- [ ] `task fmt`, `task lint` and `task test` exit 0 (09 §9 items 1–2), and the rest of 09 §9 holds.
- [ ] Hand-off notes filled in; the PR description lists the Implements IDs, and its Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
Tracking-state updates and attribution facts (T24 handles `note_arrived`), reconciliation (T33), replay (T15), mirroring notes to `refs/notes/ai`.

## Hand-off notes
- T24 implements the `note_arrived` handler (tracking status, `attribution_fact`); T33 parks reconciliation jobs on `note:<sha>`; this task enqueues and wakes them in the upload transaction.
- T15 calls `ingestNotesBody(stores, batch_org, .., false)` with a `PrincipalRef` rebuilt from `raw_batches.principal_id` (also for held batches released through its internal route, 09 §10 G36 item 10); in that mode content already present in any version is skipped.
- SHAs are stored and compared exactly as uploaded (case-sensitive, SPECS NOT-005). Callers of the `notes` repository (T24, T28, T33, T34) pass SHAs as git prints them (lowercase).
- This task creates `packages/api/src/ingest/index.ts` if T08 didn't (09 §10 A6) and adds note fixtures to `tests/fixtures/notes/` (T06's add-only folder, 09 §10 G5).
- SPECS defect to report: NOT-002 AC2 requires 404 for "none known", but 05 and notes-backend-spec §9 accept 200 or 404; this task returns 200.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- Per-route body limit: 09 §5.9 `RouteDef` has no `bodyLimit` field, but Fastify's default limit is 1 MiB and this route needs 64 MB (and T16, T19, T21 have their own limits). Suggested default: T08 adds an optional `bodyLimit?: number` to `RouteDef` (passed to Fastify's route option); if T08 did not, report it as a contract gap against 09 §5.9 and do not set a global limit of your own. A body over the limit must still render `{"error":"payload too large"}` with status 413 in the CLI error shape (map Fastify's `FST_ERR_CTP_BODY_TOO_LARGE` in the error handler, T08).
- Memory: a 64 MB body is held as one `Buffer` (gzipped by `RawArchive`). That is within the one-process model (09 §10.8 TS8); the gzip itself runs through `node:zlib` async and must not block the event loop.
- `PrincipalRef` and `NotesError` are this task's own types (09 does not define them); `NotesError` is the "package's own error class" required by 09 §9 item 3.
- The `notes` repository is a namespace export of `@gitai/core` (09 §5.0); its placeholder file `core/src/notes.ts` (T03) keeps the same exported names.

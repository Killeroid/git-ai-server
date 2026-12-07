# T21 — CAS and bundles endpoints (dormant in the client)

> Incorporates 09 §10 amendments: A1, B2, C3, C4, G27, G34, G35, G36, G39, TS1 to TS9 (§10.8, TypeScript edition).

## Task card
| Field | Value |
|---|---|
| Milestone | M3 |
| Wave | 6 |
| Size | S |
| Depends on | T12 |
| Blocks | – |
| Implements | TRN-009, TRN-010, TRN-011, TRN-012, PRV-019 (partly), CMP-002 (partly: CAS and bundle responses) |
| Branch | `task/T21-cas-bundles` |

**Goal:** implement `POST /worker/cas/upload`, `GET /worker/cas/` and `POST /api/bundles` byte-compatibly with the git-ai client, authenticated, idempotent, with CAS reads limited to the uploader and admins.

**Done when:** every box in "Definition of done" is ticked; in short: `pnpm --filter @gitai/api exec vitest run cas` and `task test:e2e -- -k T21` exit 0.

## Goal
The server implements the git-ai CLI's content-addressed store (CAS) and share-bundle endpoints exactly as the client expects, so other CLI versions that do call them work (D29). At the pinned commit nothing in the client calls them, so this is low priority: correct, idempotent, access-controlled, and small.

## Read first
- SPECS.md §7 (TRN-009 to TRN-012), §18 PRV-019.
- 09 §2, §3.6 (`cas` container key format), §4.1, §4.2 (rows for `/worker/cas/*` and `/api/bundles`), §5.2, §9
- 05 §6 (CAS), §7 (bundles), §1.2–1.4 (headers and auth gating), §11 (endpoint checklist)
- 04 §1.3 (`cas_objects`), §2 (object store prefixes)
- 02 D29, D41 (who may read prompt content)

## Context
- **Upload** `POST /worker/cas/upload`, body `{"objects":[{"hash":"<64 lowercase hex>","content":<any JSON>,"metadata":{"k":"v"}}]}` (≤ 50 objects; `metadata` omitted when empty). `hash` is SHA-256 hex of the **RFC 8785 (JCS) canonical JSON** of `content`; upstream computes it with `serde_json_canonicalizer::to_string(&content)` (Rust crate `serde_json_canonicalizer 0.3`) then SHA-256. In this edition use the `canonicalize` npm package (RFC 8785, 09 §1, §10 G27, §10.0 A7 row) then `node:crypto` SHA-256. Response 200 `{"results":[{"hash","status":"ok"|"error","error"?}],"success_count","failure_count"}`. The client deletes the whole chunk from its buffer on any 200, regardless of per-item status; on 400/500 it keeps it (best effort).
- **Read** `GET /worker/cas/?hashes=<h1>,<h2>` (≤ 100). 200 → `{"results":[{"hash","status","content"?,"error"?}],"success_count","failure_count"}`. The client treats 404 as "all missing".
- **Bundles** `POST /api/bundles`, body `{"title":"<min 1 char>","data":{"prompts":{"<hash>":<PromptRecord>},"files":{"<path>":{"annotations":{"<hash>":[[1,5],10]},"diff":"<git diff>","base_content":"<text>"}}}}` (`files` omitted when empty). 200 → `{"success":true,"id":"<string>","url":"<string>"}`; 400/500 → `{"error":"<text>"}`.
- Intended CAS content is transcript messages (`{"messages":[…]}`), i.e. prompt content. Apply the same access rule as transcripts (D41): readable by the uploader, by admins of the uploader's org and by platform superusers (reads by others audit-logged; D63, 09 §10 G34 item 10). CAS objects and bundles belong to the uploader's home org (`cas_objects.org_id`, Blob keys `cas/{org_id}/…` and `bundles/{org_id}/…`).
- Auth: 05 notes CAS uploads "may arrive unauthenticated on custom base URLs". 09 §10 C3 decides that all three endpoints **require authentication** (`core::auth::resolve_cli`); unauthenticated requests get 401 `{"error":"unauthenticated"}` (the client keeps the objects and retries later). Uploads also need scope `cas:write` (09 §10 B2; `Principal::User` has it, keys need it in their scope list); missing → 403 `{"error":"forbidden"}`.
- Error bodies on these routes use the CLI shape `{"error": "<message>"}` (09 §10 C4).
- No `bundles` table exists in 04 or 09. Bundles are blobs in the `cas` container under `bundles/{org_id}/{id}` (09 §10 C3); the returned `url` is `{PUBLIC_BASE_URL}/bundles/{id}`, which returns 404 until a bundle page is built (Phase 2).

**Onboarding without directory sync (09 §10 G35, D64).** CAS and bundle uploads from a `Principal::Pending` go through `pending::hold`; reads return 404.

## You own
- `server/packages/api/src/routes/cas.ts` (replace T08's stub), `server/packages/api/src/cas-types.ts` (zod schemas and inferred types for the three bodies), `server/packages/api/src/cas.test.ts`, `tests/fixtures/cas/` (golden JSON, see Steps 2)
- `tests/e2e/test_T21_cas_bundles.py`

## Interfaces you provide
- The three endpoints in Context, byte-compatible with upstream types `git_ai::api::types::{CasUploadRequest, CasUploadResponse, CAPromptStoreReadResponse}` (upstream Rust, `src/api/types.rs`) and the bundle types in upstream `src/api/types.rs:6-73`.
- Blob keys: `cas/{org_id}/{hash[0..2]}/{hash}` (content stored as the canonical JSON string, `Content-Type: application/json`), `bundles/{org_id}/{id}` (the request body as received plus `created_by`, `created_at` (from `stores.clock.now()`), stored as JSON).
- Rows in `cas_objects(org_id, hash, size_bytes, blob_key, metadata, uploaded_by, created_at)`.

## Interfaces you consume
- `resolveCli` → `Principal` (through T08's `cliPrincipal` resolver); `requireScope(p, "cas:write")`; `policy.canReadTranscript(p, owner)` for reads.
- T08: `AppError`, `defineRoute` with `errorShape: "cli"` and `rawBody: true`.
- `@gitai/core`: `Stores.blob` (container `BLOB_CONTAINER_CAS`), `audit.record`, `newId`, `db.withOrg`, `pending.hold`.
- `canonicalize` (npm, 09 §1) for RFC 8785.

## Steps
1. **Write the tests first** (the list in "Tests to write"); they fail against the stubs.
2. **Types** (`cas-types.ts`): define zod schemas mirroring upstream exactly (property names as upstream; `metadata` omitted from output when empty, optional fields omitted rather than `null`). Add a unit test that checks our parsed-and-serialised output against golden JSON fixtures in `tests/fixtures/cas/` taken from upstream's own examples and serde tests in `src/api/types.rs` (see TypeScript notes, question 1).
3. **Upload handler**:
   1. Resolve principal with `allowPending(cliPrincipal)` (401 if none); `requireScope(p, "cas:write")` (403 if missing). Reject bodies > 10 MB with 413. A `pending` principal → `pending.hold(tx, person, org, "cas", body, …)` and the normal success response, nothing else (09 §10 G35 item 8, G36 item 10).
   2. Parse JSON; if `objects.len() > 50` → 400 `{"error":"too many objects (max 50)"}` (the client keeps them; that's fine).
   3. For each object: lowercase and validate `hash` (64 hex) else item error `invalid_hash`; compute `sha256(canonicalize(content))` (UTF-8 bytes of the canonical string); mismatch → item error `hash_mismatch`; canonical size > 5 MB → item error `too_large`.
   4. If a `cas_objects` row exists for `(org_id, hash)` → item `ok` (idempotent; don't rewrite the blob).
   5. Otherwise `put` the canonical JSON to the blob key, then `INSERT … ON CONFLICT DO NOTHING` the row with `uploaded_by` = the principal's person id (or key id for service keys) and `metadata` as JSONB.
   6. Return 200 with per-item results and counts. A blob-store failure for one item is an item error (`storage_error`), not a 500.
4. **Read handler**:
   1. Resolve principal with `allowPending(cliPrincipal)` (401 if none; a `pending` principal gets 404, 09 §10 G35 item 7, G39 item 1). Parse `hashes` (comma-separated); more than 100 → 400; invalid hex entries → item error `invalid_hash`.
   2. Load rows; for each found row check `policy.canReadTranscript(principal, uploaded_by)`; if denied → item error `forbidden` (don't reveal content). If allowed and the principal is an admin reading someone else's object → `audit.record(tx, org, actor, "cas.read", hash, {owner})`.
   3. Fetch blobs for allowed rows; missing → item error `not_found`.
   4. If **no** hash was found at all → 404 with body `{"results":[],"success_count":0,"failure_count":<n>}`; otherwise 200.
5. **Bundles handler**: resolve principal (401); validate `title` non-empty and `data.prompts` is an object (400 `{"error":"…"}` otherwise); body ≤ 10 MB; `id = newId()`; put blob; return `{"success":true,"id":"<uuid>","url":"{PUBLIC_BASE_URL}/bundles/<uuid>"}`. Bundles are not deduplicated.
6. Log counts only; never log `content`.
7. Run the tests and the Definition of done commands; fix until they pass.

## Rules and edge cases
- Same object uploaded twice (same or different uploader) → both `ok`, one row, `uploaded_by` stays the first uploader.
- `hash` in mixed case → normalize to lowercase before compare and storage.
- Empty `objects` array → 200 with zero counts.
- JCS canonicalization must match upstream's crate output exactly. Use the `canonicalize` package (09 §1, no approval needed). Content numbers go through JavaScript `JSON.parse`, so integers above 2^53 inside `content` cannot round-trip exactly; see TypeScript notes, question 2.
- Retention/erasure of CAS objects is handled by T41 through `uploaded_by`.

## Tests to write
Unit tests (`server/packages/api/src/cas.test.ts`; `pnpm --filter @gitai/api exec vitest run cas`):
1. `types_match_upstream` (Steps 2: our serialised output equals the golden JSON taken from upstream's types).
2. `hash_matches_upstream_algorithm` — content `{"b":1,"a":[1,2]}` → hash equals SHA-256 of `{"a":[1,2],"b":1}`.

E2E (`tests/e2e/test_T21_cas_bundles.py`, using a `dev_user`'s OAuth bearer from its credentials file):
3. `test_upload_ok_and_idempotent` — upload two valid objects → 200, `success_count == 2`; upload again → 200, still one row each in `cas_objects`.
4. `test_upload_hash_mismatch` — one object with a wrong hash → 200, that item `status == "error"`, `error == "hash_mismatch"`, `failure_count == 1`.
5. `test_upload_unauthenticated` — no auth → 401 on all three endpoints; a personal key without `cas:write` → 403 on upload.
6. `test_upload_too_many` — 51 objects → 400.
7. `test_read_owner_and_other` — Alice uploads; Alice reads → content equals the uploaded `content`; Bob (member) reads → item `forbidden`; admin reads → content returned and one `audit_log` row `cas.read`.
8. `test_read_all_missing_404` — read two unknown hashes → 404.
9. `test_bundle_created` — POST a minimal bundle → 200 `success == true`, `id` and `url` present, `url` starts with `PUBLIC_BASE_URL + "/bundles/"`, blob `bundles/{org_id}/{id}` exists.
10. `test_bundle_empty_title` — `title: ""` → 400 with `{"error": …}`.

## Definition of done
- [ ] All tests listed in "Tests to write" exist and pass.
- [ ] `pnpm --filter @gitai/api exec vitest run cas` exits 0 (includes an idempotency test: the same upload handled twice leaves one `cas_objects` row and one blob write).
- [ ] `task test:e2e -- -k T21` exits 0.
- [ ] No `content` or prompt text appears in api logs during the e2e run (`docker compose -f deploy/compose/compose.yaml logs api | grep -c <marker>` prints 0 for a marker string placed in test content).
- [ ] 09 §9 checklist passes (`task fmt`, `task lint`).
- [ ] Hand-off notes filled in; the PR description lists the Implements IDs, and its Evidence block is the real, unedited output of the Definition-of-done commands above, run on a committed tree (never retyped or summarised).

## Out of scope
- A bundle viewing page (Phase 2). Per-repo ACLs (Phase 2). Erasure of CAS objects (T41).

## Hand-off notes
- Bundles live in the `cas` container at `bundles/{org_id}/{id}` with no table (09 §10 C3).
- Open question: the bundle `url` has no viewer until Phase 2 (SPECS §7.4).
- RFC 8785 uses the `canonicalize` npm package (09 §1, §10 G27, §10.0 A7 row).
- For T41: CAS ownership is `cas_objects.uploaded_by`; delete blob and row together.
- For I2: these endpoints are contract-tested only; the pinned CLI never calls them.

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
1. **`types_match_upstream` cannot call the upstream Rust types.** Rust compared our structs with `git_ai::api::types` in-process. The TypeScript server only reaches upstream through `@gitai/compat` and `@gitai/native` (09 §5.4), and neither exposes the CAS or bundle types. Why it matters: byte compatibility with the client (CMP-002). Suggested default: golden JSON fixtures in `tests/fixtures/cas/` written from upstream's documented examples, and a hand-off request to T06 or T44's weekly drift job to regenerate or diff them against upstream HEAD with a small Rust bin in `server/packages/native` (a 09 §5.4 addition, so ask first). Until then the e2e contract tests are the check.
2. **Integer precision inside `content`.** The hash is over the RFC 8785 form of `content`, and the server receives `content` as parsed JSON. A JSON number above 2^53 in transcript content would be rounded by `JSON.parse` before hashing, so the hash would not match the client's. Why it matters: a spurious `hash_mismatch`. 09 §5.0 only forbids parsing metrics and OTLP bodies. Suggested default: accept this limit (transcript messages seldom carry such integers), record it, and cover it with a test that expects `hash_mismatch` rather than a crash; the proper fix would be a `@gitai/compat` canonicalisation over raw bytes (ask first).
3. **Raw bodies.** All three routes use `rawBody: true` so the 10 MB limit and the exact bytes are available (the pending-hold path stores the bytes as received); the handler then `JSON.parse`s with a zod schema.
- **Audit 2026-12-02: ACCEPTED LIMIT (09 §5.4).** An integer above 2^53 inside JSON that reaches TypeScript through a JavaScript parse (transcript `raw_json`, CAS `content`, `DecodedEvent.raw`) may lose precision; the raw bytes are always archived unchanged, hashes of metrics events come from the original bytes, and a test expects a clean outcome (never a crash) for such input.

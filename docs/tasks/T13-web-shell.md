# T13 — Web shell: layout, login, device, API keys, install pages, page stubs

> Incorporates 09 §10 amendments: G34, G35, G36, G37, G39, TS1 to TS9 (§10.8, TypeScript edition).

**Final consistency resolutions (09 §10 G39 item 4).** The login page reads `provider_id` from `POST /auth/discover` and sends the user to `/auth/oidc/{provider_id}/login?login_hint=<email>`.

## Task card
| Field | Value |
|---|---|
| Milestone | M1 |
| Wave | 6 |
| Size | M |
| Depends on | T10, T11, T12, T20 |
| Blocks | T37, T40, T47, T48, T50 |
| Implements | ORG-020 (partly: the waiting page), ORG-015, DSH-025, IDN-039 (partly: the "creator left" badge), IDN-014 (partly: the `/device` page), IDN-021 (partly: the `/install` page), IDN-036 (partly: `/me` redirects to login; content in T37), PRV-008 (partly: the shell shows no person picker) |
| Branch | `task/T13-web-shell` |

**Goal:** A Next.js shell every web task builds into (layout, auth handling, typed API client, design tokens, a stub for every page in 09 §4.3) plus the four M1 pages: `/login`, `/device`, `/settings/api-keys`, `/install`.

**Done when:** every box in "Definition of done" is ticked; in short: `cd web && pnpm lint && pnpm format:check && pnpm typecheck && pnpm test && pnpm test:e2e` exits 0; `find web/src/app -name page.tsx | wc -l` prints 34 (see "Definition of done").

## Goal
A Next.js app that every later web task builds into: shared layout and navigation, authentication handling, a typed API client, design tokens, and a stub for every page in 09 §4.3. It also delivers the four pages needed for M1: `/login`, `/device` (approve a CLI login), `/settings/api-keys`, and `/install` (one-line install command with a nonce).

## Read first
- `SPECS.md` §17 DSH-025 (web app calls only the api), §4 IDN-014, IDN-021, IDN-036, §18 PRV-008.
- `09-build-contracts.md` §1 (Node 22, pnpm 9, Next.js 15 App Router, React 19, TypeScript strict, CSS Modules, vitest, Playwright), §2 (`web/`), §4.1 (CSRF header, cookie), §4.2–4.4 (routes and shapes: `SessionInfo`, `ApiKey`, `ApiKeyCreated`), §9.
- The "Interfaces you provide" sections of `tasks/T10-web-login-identity.md`, `tasks/T11-device-flow.md` and `tasks/T12-api-keys-auth.md` (endpoint behaviour); the scope list in 09 §10 B2.
- `05-client-api-contract.md` §2.4 (install nonce: `INSTALL_NONCE` and `API_BASE` env vars), §2.6 (`/me` page is opened by `git-ai personal-dashboard`), §9 (releases: `GET /worker/releases` → `{"channels": {"latest": {"version": …}}}`).

## Context
- The browser talks to one origin (`PUBLIC_BASE_URL`). The ingress (Caddy in dev, T02) routes `/v1/*`, `/auth/*`, `/worker/*`, `/api/*`, `/hooks/*` to the api and everything else to `web`. So the web app calls the api with **relative URLs** from client components; the session cookie goes along automatically.
- Use **client-side data fetching** for authenticated data (`"use client"` components with `fetch`). Do not call the api from server components (no cookie forwarding needed).
- Auth: `GET /v1/session` → `SessionInfo` or `401`. On `401`, redirect to `/login?return_to=<current path>`.
- `/login` is email-first (09 §10 G35 item 4): an email field, then `POST /auth/discover`; for `oidc` a button "Sign in with <provider_name>" → `window.location = "/auth/oidc/{provider_id}/login?login_hint=…&return_to=…"`; for `email_code` the `EmailCodeForm`; both when both are offered. When `NEXT_PUBLIC_DEV_AUTH=1`, it also shows a dev form (email, role, teams comma-separated) that `POST`s `/auth/dev-login` and then navigates to `return_to`. Show the `error` query value from `/auth/callback` failures in plain words: `state_invalid` → "Your sign-in link expired. Try again."; `account_disabled` → "Your account is disabled. Contact an administrator."; others → "Sign-in failed. Try again."
- Every mutating request sends header `X-Requested-With: gitai-web` (09 §4.1).
- Navigation (top bar, under `/o/{slug}/`, 09 §10 G34 item 14): Overview `/o/{slug}/`, Repos `/o/{slug}/repos`, My data `/o/{slug}/me`; Admin `/o/{slug}/admin` only when `session.org.role === "admin"` or the caller is a platform superuser; Platform `/platform` when `platform_roles` is not empty; the org switcher; account menu with API keys `/settings/api-keys`, Install `/install`, Sign out (`POST /auth/logout` → `/login`).
- Per-person views: the shell shows a person picker only when `session.org.can_view_people` is true (org admins and platform superusers and analysts in any flag state; managers only with the flag on; PRV-008, D63). Members and managers with the flag off never see one. (Pages owned by T37/T40 follow the same rule.)

**Multiple orgs (09 §10 G34, D63).** Org pages move under `/o/[slug]/…`; `/` and `/me` redirect to the home org (ORG-015). `web/src/lib/api.ts` sends `X-Gitai-Org` from the current path. The header gets an org switcher (orgs from `GET /v1/session`, which now returns `orgs` and `platform_roles`) and a `Platform` link for platform roles. Stub pages for `/platform/*` (T47).

**Onboarding without directory sync (09 §10 G35, D64).** `/login` becomes email-first: an email field, then the methods from `POST /auth/discover` (a provider button, a code form, or both). New page `/pending` ("Your request to join <org> is waiting for an admin"); every other page redirects there while `GET /v1/session` says `pending: true`.

**Consistency resolutions (09 §10 G36 items 2 and 18).** `SessionInfo` has the G36 item 2 shape (`pending`, `home_org_slug`, `orgs`, `platform_roles`, `platform_data_access`, and `org` with `role`, `per_person_views`, `can_view_people`, `can_read_transcripts`); navigation and pickers read `org.role` and `org.can_view_people` instead of a global role. Org pages live under `web/src/app/o/[slug]/` (T37, T40, T41 and T48 own their pages there). This task owns the redirect pages `web/src/app/page.tsx` (`/` → `/o/{home}/`) and `web/src/app/me/page.tsx` (`/me` → `/o/{home}/me`), `web/src/app/pending/page.tsx`, `web/src/app/o/[slug]/layout.tsx` (sets the org for `api.ts` and renders the org switcher) and a placeholder `web/src/components/auth/EmailCodeForm.tsx` that T48 replaces; `/login` renders it when discovery offers `email_code`.

**Owner answers of 2026-10-30 (09 §10 G37, D65).** The API-key page offers the `admin:settings` scope when an org admin creates an org key.

## You own
```
web/package.json, web/pnpm-lock.yaml, web/.nvmrc, web/tsconfig.json, web/next.config.ts, web/eslint.config.mjs, web/playwright.config.ts
web/src/app/layout.tsx, web/src/app/globals.css
web/src/styles/tokens.css
web/src/lib/api.ts, web/src/lib/session.tsx, web/src/lib/types.ts
web/src/components/ (Shell, Nav, AuthGate, PageStub, Button, Table, Field, CopyButton, ErrorBanner)
web/src/app/login/page.tsx, web/src/app/device/page.tsx, web/src/app/settings/api-keys/page.tsx, web/src/app/install/page.tsx
web/src/app/page.tsx and web/src/app/me/page.tsx (redirects to the home org), web/src/app/pending/page.tsx
web/src/app/o/[slug]/layout.tsx, the org switcher (web/src/components/OrgSwitcher.tsx)
web/src/components/auth/EmailCodeForm.tsx (placeholder; T48 replaces it)
stub pages (see Steps, step 6); each passes to its owner
web/tests/ (vitest + Playwright for the pages above)
deploy image: web/Dockerfile (Next.js standalone output)
```

## Interfaces you provide
`web/src/lib/types.ts` — TypeScript types copied exactly from 09 §4.4 (`SessionInfo`, `ApiKey`, `ApiKeyCreated`, `Transcript`, `PrAttribution`, `CoverageRow`) plus `DeviceInfo` and `InstallNonce` from T11.

`web/src/lib/api.ts`:
```ts
export class ApiError extends Error { status: number; code: string }
export async function apiGet<T>(path: string): Promise<T>;
export async function apiSend<T>(method: "POST" | "PUT" | "PATCH" | "DELETE", path: string, body?: unknown): Promise<T>; // PATCH for T47 and T48 routes
// both: credentials "same-origin"; send X-Requested-With: gitai-web on every request;
// 401 → window.location.assign(`/login?return_to=${encodeURIComponent(location.pathname + location.search)}`), then throw;
// non-2xx → parse {"error":{"code","message"}} and throw ApiError; 204 → return undefined as T.
```
`web/src/lib/session.tsx`: `SessionProvider` (loads `/v1/session` once) and `useSession(): { session: SessionInfo | null; loading: boolean }`.

`web/src/components/AuthGate.tsx`: renders children only when a session exists; when `session.pending` is true it redirects to `/pending` (09 §10 G35 item 7); `requireAdmin` prop (org admin of the current org, or platform superuser) shows "You need administrator access" otherwise.

`web/src/components/PageStub.tsx`: `<PageStub title="Repos" owner="T37" />` renders the title and "This page is built in task T37."

## Interfaces you consume
- `GET /v1/session`, `POST /auth/logout`, `POST /auth/dev-login` (T10)
- `GET /v1/device/{user_code}`, `POST /v1/device/{user_code}/approve|deny`, `POST /v1/install-nonce` (T11)
- `GET/POST/DELETE /v1/api-keys` (T12)
- `GET /worker/releases` (T20) for the pinned version shown on `/install`. If it returns non-200, show the command without `GIT_AI_RELEASE_TAG`.
Until those tasks land, Playwright tests mock them with `page.route`.

## Steps
1. `pnpm create next-app` equivalent by hand: Next.js 15, App Router, TypeScript strict, ESLint, `src/` dir, no Tailwind. `next.config.ts`: `output: "standalone"`, `poweredByHeader: false`.
2. `tokens.css`: define color tokens on `:root` (light), redefine under `@media (prefers-color-scheme: dark)` with `:root:not([data-theme="light"])` and again under `:root[data-theme="dark"]`. Tokens: `--bg`, `--surface`, `--fg`, `--muted`, `--border`, `--accent`, `--ai` (AI-attributed lines), `--human`, `--untracked`, `--ok`, `--warn`, `--bad`; font tokens `--font-body` (system UI stack), `--font-mono`. `body` uses `background: var(--bg)`. Side gutter: `padding-inline: max(16px, env(safe-area-inset-left))`.
3. `layout.tsx`: `<SessionProvider><Shell>{children}</Shell></SessionProvider>`; `Shell` renders the top bar per Context except on `/login` and `/device`'s logged-out state.
4. `api.ts`, `session.tsx`, `types.ts` per Interfaces you provide.
5. Pages owned here:
   - **`/login`**: per Context.
   - **`/device`**: read `user_code` from the query; if absent show an input (format hint `XXXX-XXXX`). Wrap in `AuthGate` (login first, then come back). Call `GET /v1/device/{code}`: `pending` → show "Approve sign-in for git-ai on your machine?" with the code in large monospace, buttons **Approve** and **Deny**; `approved` → "Approved. You can return to your terminal."; `denied` → "This sign-in was denied. Run `git-ai login` again if that was a mistake."; `404` (unknown or expired, T11) → "That code wasn't found or has expired. Run `git-ai login` again."
   - **`/settings/api-keys`**: table of keys (`name`, `key_prefix…`, type, scopes, created, expires, last used, status) from `GET /v1/api-keys`; a key with `created_by_active === false` shows a "creator left" badge (IDN-039); admins get a toggle "All keys" (`?all=true`). Form "Create personal key" (name, expiry days default 90). Admins additionally see "Create org key" (name, type service/ci, one checkbox per scope in 09 §10 B2). After create, show the key once in a dialog with a Copy button and the text "This key is shown once." Revoke button with an in-page confirmation step (no `window.confirm`).
   - **`/install`**: button "Generate install command" → `POST /v1/install-nonce`; render:
     ```
     curl -fsSL <PUBLIC_BASE_URL>/worker/releases/latest/download/install.sh | INSTALL_NONCE=<nonce> API_BASE=<PUBLIC_BASE_URL> GIT_AI_RELEASE_TAG=<version> bash
     ```
     `<PUBLIC_BASE_URL>` = `window.location.origin`; `<version>` from `GET /worker/releases` → `channels.latest.version`. Show expiry ("valid for 1 hour, single use") and a Copy button. Below, the fallback: "Or run `git-ai login` after installing."
6. **Stub pages** (each a `PageStub` inside `AuthGate`; admin pages with `requireAdmin`):
   - T37, under `/o/[slug]`: `/o/[slug]` (org overview), `/o/[slug]/teams/[id]`, `/o/[slug]/repos`, `/o/[slug]/repos/[id]`, `/o/[slug]/prs/[id]`, `/o/[slug]/me`, `/o/[slug]/sessions/[key]`
   - T40, under `/o/[slug]`: `/admin`, `/admin/settings`, `/admin/identity`, `/admin/agents`, `/admin/teams`, `/admin/repos`, `/admin/otel`, `/admin/audit`, `/admin/coverage`
   - T41: `/o/[slug]/admin/erasure`
   - T48: `/o/[slug]/admin/members`, `/o/[slug]/admin/join-requests`, `/o/[slug]/admin/sign-in`
   - T47 (with `requirePlatform`): `/platform`, `/platform/orgs`, `/platform/settings`, `/platform/roles`, `/platform/health`, `/platform/providers`, `/platform/erasure` (09 §10 G37 item 6)
7. `web/Dockerfile`: multi-stage (node:22-alpine), `pnpm install --frozen-lockfile`, `pnpm build`, run `node server.js` on port 3000 as non-root.
8. Scripts in `package.json`: `dev`, `build`, `start`, `lint` (`eslint . --max-warnings 0`, flat config with the Next.js rules; 09 §9 item 1), `format:check` (`prettier --check .`; Prettier 3 is in 09 §1 and 09 §9 item 1; T01's `task fmt` calls `pnpm -C web run --if-present format:check`), `format` (`prettier --write .`), `typecheck` (`tsc --noEmit`), `test` (vitest), `test:e2e` (`playwright test`; extra arguments are forwarded, so `pnpm -C web test:e2e tests/I5` runs one folder).
9. `web/playwright.config.ts`: `testDir: 'tests'`; `use.baseURL = process.env.PLAYWRIGHT_BASE_URL` when set (tests then run against an already-running stack, and `ignoreHTTPSErrors` stays `false` because the e2e/host trusts the mkcert CA); when unset, `webServer` starts `pnpm dev` on port 3000 and `baseURL` is `http://localhost:3000` with API calls mocked by `page.route`. Later tasks (T37, T40, T41, I5) put specs in `web/tests/<area>/` and run them with `pnpm -C web exec playwright test tests/<area>` or `pnpm -C web test:e2e tests/<area>`; both are equivalent.

## Rules and edge cases
- No `alert`/`confirm`/`prompt`; build confirmations into the page.
- Keys, nonces and tokens are never stored in `localStorage` or logged to the console.
- All text is plain and specific (e.g. "Revoke key", then "Key revoked").
- Pages work at 400 px width with no horizontal scroll; tables scroll inside their own container.
- Accessibility: every input has a label; focus states visible; buttons are `<button>`.

## Tests to write
Name each test as below and put the SPECS ID it proves in a comment above it.

vitest (`web/tests/unit/`):
1. `api.test.ts` (DSH-025): `apiGet` sends `X-Requested-With: gitai-web`; on 401 calls `location.assign` with `/login?return_to=%2Fo%2Facme%2Frepos` (from `/o/acme/repos`, 09 §10 G34 item 14); on `{"error":{"code":"forbidden","message":"x"}}` 403 throws `ApiError{status:403, code:"forbidden"}`; 204 resolves `undefined`.
2. `types.test.ts`: a sample `SessionInfo` JSON from T10's test fixture type-checks (compile-time test via `satisfies`).

Playwright (`web/tests/e2e/`, mocking the api with `page.route`):
3. `login.spec.ts` (IDN-036, DSH-025): unauthenticated visit to `/o/acme/repos` → redirected to `/login?return_to=%2Fo%2Facme%2Frepos`; with `NEXT_PUBLIC_DEV_AUTH=1`, filling the dev form posts `/auth/dev-login` and lands on `/o/acme/repos`.
4. `device.spec.ts` (IDN-014): `/device?user_code=BCDF-GHJK` with `GET /v1/device/BCDF-GHJK → {"status":"pending"}` shows the code; clicking Approve sends `POST …/approve` with the CSRF header; then shows "Approved".
5. `api-keys.spec.ts` (IDN-023, IDN-025, IDN-039): create personal key → dialog shows the key once; closing and reloading shows only the prefix; revoke flow sends `DELETE` after the in-page confirm; a mocked key with `created_by_active: false` shows the "creator left" badge.
6. `install.spec.ts` (IDN-021): generated command contains `INSTALL_NONCE=`, `API_BASE=<origin>` and `GIT_AI_RELEASE_TAG=v1.7.7` when `/worker/releases` returns that version.
7. `admin-nav.spec.ts` (IDN-034): Admin link visible for `org.role: "admin"`, hidden for `member`; a member visiting `/o/acme/admin` sees "You need administrator access".
7a. `no-person-picker.spec.ts` (PRV-008): with `per_person_views: false` and `org.can_view_people: false` in the mocked `SessionInfo` (role `member`, and again `manager`), the shell on `/o/acme/`, `/o/acme/repos` and `/settings/api-keys` contains no element with text "Person" or `data-testid="person-picker"`; with role `admin` (`can_view_people: true`) the picker is present.
7c. `pending-redirect.spec.ts` (ORG-020): with `pending: true` in the mocked `SessionInfo`, visiting `/o/acme/` lands on `/pending`.
7b. `me-redirect.spec.ts` (IDN-036, ORG-015): unauthenticated visit to `/me` → `/login?return_to=%2Fme`; signed in, `/me` → `/o/{home}/me`.

Playwright against the real stack (`web/tests/e2e/device-real.spec.ts`, tagged `@stack`, run with `PLAYWRIGHT_BASE_URL=https://gitai.localtest.me pnpm test:e2e --grep @stack` after `task stack:up` with `NEXT_PUBLIC_DEV_AUTH=1`; skipped when `PLAYWRIGHT_BASE_URL` is unset):
8. `device page approves a real device code` (IDN-014): `request.post('/worker/oauth/device/code', {data: {}})` → user code; dev-login through `/login`; open `/device?user_code=<code>`; click Approve; then `request.post('/worker/oauth/token', {device_code grant, client_id: "git-ai-cli"})` → 200 with an `access_token`.

## Definition of done
- [ ] All tests listed in "Tests to write" exist with those names and pass.
- [ ] `cd web && pnpm install --frozen-lockfile && pnpm lint && pnpm format:check && pnpm typecheck && pnpm test && pnpm test:e2e` exits 0 (the `@stack` spec is skipped without `PLAYWRIGHT_BASE_URL`).
- [ ] With `task stack:up` running: `cd web && PLAYWRIGHT_BASE_URL=https://gitai.localtest.me pnpm test:e2e --grep @stack` exits 0.
- [ ] `task fmt` and `task lint` exit 0 from the repo root (they call `pnpm -C web run --if-present format:check`, `pnpm -C web lint` and `pnpm -C web typecheck`).
- [ ] `docker build -f web/Dockerfile web` succeeds, and the container (`docker run -p 3000:3000 <image>`) answers `curl -s -o /dev/null -w '%{http_code}' http://localhost:3000/login` with `200`.
- [ ] `find web/src/app -name page.tsx | wc -l` prints `34` (7 built here: the four M1 pages, `/pending` and the two redirects; stubs: 7 for T37, 9 for T40, 1 for T41, 3 for T48, 7 for T47) and the list matches 09 §4.3.
- [ ] Manual check at 400 px width: no horizontal page scroll on the four built pages.
- [ ] Hand-off notes filled in; the PR description lists the Implements IDs, and its Evidence block holds the real, unedited output of the Definition-of-done commands, run on a committed tree (never retyped).

## Out of scope
Dashboard pages and charts (T37), admin pages (T40), the `/me` content (T37).

## Hand-off notes
- T37 and T40 replace `PageStub` files only; they use `apiGet`/`apiSend`, `useSession`, `AuthGate` and the tokens in `tokens.css` (`--ai`, `--human`, `--untracked` for attribution colours). They must also render per-person UI only when `session.org.can_view_people` is true (never for members, nor for managers while `per_person_views` is false; PRV-008).
- `NEXT_PUBLIC_DEV_AUTH` (09 §10 F2) is a build-time variable for the web image; set it to `1` only in dev/test compose.
- The install command depends on T20 serving `install.sh` under `/worker/releases/latest/download/install.sh`.
- `format:check` uses Prettier (09 §1 lists `prettier 3`; the Rust-era build had no formatter and used ESLint only). Use the same Prettier settings as the root `.prettierrc` (T01).

## TypeScript notes and open questions
> **Audit 2026-12-02.** Items below that 09 §5 or §10.8 (TS11 to TS13) now answer are resolved: 09 wins over a suggested default here. Only items that 09 does not answer are real open questions for the hand-off.
- Edition change: this task is already TypeScript, so only the amendment line, the formatter wording (Prettier is now in 09 §1) and the evidence wording changed.
- Open question: 09 §2 gives the root `package.json`, `pnpm-workspace.yaml` and `.nvmrc` to T01 and says nothing about whether `web/` is a workspace member. The seeded `deploy/compose/compose.yaml` builds `web` with context `../../web` and `web/Dockerfile`, which only works if `web/` is self-contained (own `package.json`, own `pnpm-lock.yaml`, own `.nvmrc`, as this task's "You own" lists). Suggested default: keep `web/` self-contained and ask T01 to leave it out of `pnpm-workspace.yaml` (or to list `server/packages/*` only), so `cd web && pnpm install --frozen-lockfile` works as written and the Docker context stays `web`.
- `web` shares no code with the server packages; wire types are copied into `web/src/lib/types.ts` from 09 §4.4, as before.

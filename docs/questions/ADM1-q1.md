# ADM1-q1: two per-org switches for email codes, and what discover reveals

**Passages:** docs/09-build-contracts.md section 10 G35 items 1 and 4 (`orgs.email_code_enabled`, default false, changed by org admins with `PATCH /v1/admin/org`), and the owner decision of 2026-12-06 ("`auth.email_code_enabled`, default true").

**Problem 1:** an org now has two switches for the same thing. The column `orgs.email_code_enabled` (default false) and the setting `auth.email_code_enabled` (default true). Codes work only when both are on, so "email codes stay on by default" is true for the setting, but an org still has to have the column turned on first (as before).

**Implemented:** the setting is an additional gate; the column is untouched.

**Decision wanted:** either keep both (the setting as the admin's quick off switch), or make the column the only switch and drop the setting, or have the setting replace the column in `mayUseCode` and `discover` (then the column default false would no longer gate anything and every org would have codes on by default, which is a bigger change).

**Problem 2:** `POST /auth/discover` now answers `{methods: []}` for an address that belongs to an org with the setting off (the login page hides the option, as asked). An unknown address gets the generic `["email_code"]`, so the two answers differ and reveal that a known address belongs to an org that turned codes off. Under the platform kill switch every address gets `[]`, so nothing leaks there.

**Decision wanted:** accept this small membership signal, or always answer `["email_code"]` for unknown addresses too and hide the option only after a failed request.

## Answer

**Problem 1: owner decided 2026-12-06:** email codes are on by default for every org; `auth.email_code_enabled` is the only gate for members. The `orgs.email_code_enabled` column stays but gates nothing (follow-up: drop it in a later migration); `PATCH /v1/admin/org` writes the setting, the platform org routes accept and ignore the field.

**Problem 2: Answer: owner accepted, 2026-12-06.** `discover` keeps hiding `email_code` for a known address in an org that turned codes off; the small membership signal is an accepted trade-off.

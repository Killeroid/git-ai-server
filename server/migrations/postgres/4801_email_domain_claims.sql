-- T48 (09 section 10.8 TS31 item 1): an allowed email domain is a claim that a platform superuser or operator approves.
-- Additive only (09 section 3.3). Rows that exist stay approved; a pending claim holds the domain (it is still the primary key).
ALTER TABLE org_email_domains
  ADD COLUMN IF NOT EXISTS status text NOT NULL DEFAULT 'approved' CHECK (status IN ('pending','approved'));
ALTER TABLE org_email_domains ADD COLUMN IF NOT EXISTS requested_by uuid NULL;
ALTER TABLE org_email_domains ADD COLUMN IF NOT EXISTS decided_by uuid NULL;
ALTER TABLE org_email_domains ADD COLUMN IF NOT EXISTS decided_at timestamptz NULL;

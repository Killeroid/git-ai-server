-- PRV2: short-lived access windows an org admin (or a platform superuser or analyst acting in the org) grants themselves,
-- with a stated reason, before reading person-level data (setting privacy.admin_access_requires_reason, default on).
-- Additive only. person_ids NULL means every person in the org.
CREATE TABLE IF NOT EXISTS person_access_windows (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  actor_person_id uuid NOT NULL REFERENCES people(id) ON DELETE CASCADE,
  reason text NOT NULL CHECK (char_length(reason) BETWEEN 10 AND 500),
  person_ids uuid[] NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  ended_at timestamptz NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT person_access_windows_span CHECK (ends_at > starts_at));
CREATE INDEX IF NOT EXISTS person_access_windows_actor ON person_access_windows (actor_person_id, org_id, ends_at);

DROP TRIGGER IF EXISTS person_access_windows_set_updated_at ON person_access_windows;
CREATE TRIGGER person_access_windows_set_updated_at BEFORE UPDATE ON person_access_windows
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- row-level security, as on every org-owned table (09 section 10 G34 item 11, G39 item 5, G53)
ALTER TABLE person_access_windows ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON person_access_windows;
CREATE POLICY org_isolation ON person_access_windows
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all')
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all');

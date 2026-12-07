-- T50 (09 section 10 G40 item 4): monthly API-equivalent budgets for the org, a team or a person, and the alerts the worker
-- job `budget_check` has sent. Additive only.
CREATE TABLE IF NOT EXISTS budgets (
  id uuid PRIMARY KEY,
  org_id uuid NOT NULL,
  scope_kind text NOT NULL CHECK (scope_kind IN ('org','team','person')),
  scope_id uuid NULL,
  monthly_usd numeric(12,2) NOT NULL CHECK (monthly_usd > 0),
  alert_percents int[] NOT NULL DEFAULT '{80,100}',
  created_by uuid NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
  -- an org budget has no scope id; a team or person budget has one
  CONSTRAINT budgets_scope_id_matches_kind CHECK ((scope_kind = 'org') = (scope_id IS NULL)),
  CONSTRAINT budgets_scope_unique UNIQUE NULLS NOT DISTINCT (org_id, scope_kind, scope_id));

-- One row per budget, calendar month (the first day, UTC) and threshold; the row is the claim that the emails go out.
CREATE TABLE IF NOT EXISTS budget_alerts (
  org_id uuid NOT NULL,
  budget_id uuid NOT NULL REFERENCES budgets(id) ON DELETE CASCADE,
  month date NOT NULL,
  percent int NOT NULL CHECK (percent > 0),
  sent_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (budget_id, month, percent));
CREATE INDEX IF NOT EXISTS budget_alerts_org ON budget_alerts (org_id, month);

DROP TRIGGER IF EXISTS budgets_set_updated_at ON budgets;
CREATE TRIGGER budgets_set_updated_at BEFORE UPDATE ON budgets
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();
DROP TRIGGER IF EXISTS budget_alerts_set_updated_at ON budget_alerts;
CREATE TRIGGER budget_alerts_set_updated_at BEFORE UPDATE ON budget_alerts
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- row-level security, as on every org-owned table (09 section 10 G34 item 11, G39 item 5, G53)
ALTER TABLE budgets ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON budgets;
CREATE POLICY org_isolation ON budgets
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all')
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all');
ALTER TABLE budget_alerts ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS org_isolation ON budget_alerts;
CREATE POLICY org_isolation ON budget_alerts
  USING (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all')
  WITH CHECK (org_id = NULLIF(current_setting('app.org_id', true), '')::uuid OR current_setting('app.org_scope', true) = 'all');

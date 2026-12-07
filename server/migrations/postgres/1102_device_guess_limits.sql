-- T11 review R1: failed device user-code lookups per signed-in person, in a fixed window (09 section 3.3, 10 A8; additive only).
-- Deployment-level (no org_id, no row-level security, 09 section 10 G34 item 2). Holds a person id, the window start and a
-- count: never a guessed code or any secret. Rows older than their window are removed by the hourly purge in oauth.ts.
CREATE TABLE IF NOT EXISTS oauth_device_guesses (
  person_id uuid PRIMARY KEY REFERENCES people(id) ON DELETE CASCADE,
  window_start timestamptz NOT NULL,
  failures int NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE OR REPLACE TRIGGER oauth_device_guesses_set_updated_at BEFORE UPDATE ON oauth_device_guesses
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

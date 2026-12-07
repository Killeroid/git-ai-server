-- T11: device-code polling state and one row per issued OAuth access token (09 section 3.3, 10 A8, G1; additive only).
-- last_polled_at: when the CLI last polled a pending code, for `slow_down`. approved_at: when the person approved it.
ALTER TABLE oauth_device_codes ADD COLUMN IF NOT EXISTS last_polled_at timestamptz NULL;
ALTER TABLE oauth_device_codes ADD COLUMN IF NOT EXISTS approved_at timestamptz NULL;

-- Deployment-level (no org_id, no row-level security, 09 section 10 G34 item 2). Refresh does not rotate the refresh
-- token, so two CLI processes can refresh at once; every access token they receive needs its own row (IDN-018).
-- Revoking the oauth_tokens row revokes every access token of it (the join in oauth.personForAccessToken).
CREATE TABLE IF NOT EXISTS oauth_access_tokens (
  access_hash text PRIMARY KEY,   -- sha256 hex of the access JWT string
  token_id uuid NOT NULL REFERENCES oauth_tokens(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS oauth_access_tokens_token ON oauth_access_tokens (token_id);
CREATE INDEX IF NOT EXISTS oauth_access_tokens_expires ON oauth_access_tokens (expires_at);
CREATE OR REPLACE TRIGGER oauth_access_tokens_set_updated_at BEFORE UPDATE ON oauth_access_tokens
  FOR EACH ROW EXECUTE FUNCTION set_updated_at();

-- T10: additive only (09 section 3.3, 10 A8). The seeded 0401_init.sql already holds oidc_login_states
-- (09 section 10 G36 item 7), so this file adds only what the task needs on top of it.

-- 09 section 10 G13: who set a team's parent. T40's admin route sets 'admin'; the directory sync never overwrites those.
ALTER TABLE teams ADD COLUMN IF NOT EXISTS parent_source text NOT NULL DEFAULT 'entra'
  CHECK (parent_source IN ('entra','admin'));

-- /auth/login deletes expired login states by expires_at.
CREATE INDEX IF NOT EXISTS oidc_login_states_expires_idx ON oidc_login_states (expires_at);

-- T10-R3: the login state is bound to the browser that started the login: sha256 hex of a random cookie value.
ALTER TABLE oidc_login_states ADD COLUMN IF NOT EXISTS binder_hash text NULL;

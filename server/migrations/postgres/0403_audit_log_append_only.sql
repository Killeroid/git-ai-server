-- SEC1 (09 section 10.8 TS16 item 4): the audit trail is append-only for the runtime role.
-- 0401 granted SELECT, INSERT, UPDATE, DELETE on every table to gitai_app_rw (G24); a compromised api or worker
-- could therefore rewrite or erase audit rows. Take UPDATE, DELETE and TRUNCATE away from audit_log only.
-- REVOKE is idempotent. The default privileges of 0401 apply to tables created later, not to this one, so
-- nothing re-grants these; a later task that must purge or anonymise audit rows uses a security-definer function.
REVOKE UPDATE, DELETE, TRUNCATE ON audit_log FROM gitai_app_rw;

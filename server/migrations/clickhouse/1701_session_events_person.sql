-- T17 (09 section 10 A8, C2): the columns the transcript writer fills. person_id and excluded are already in 0401; they are
-- re-asserted so a database that predates them still gets them. event_hash is new. Additive and idempotent.
ALTER TABLE {{CH_DB}}.fact_session_events ADD COLUMN IF NOT EXISTS person_id Nullable(UUID);
ALTER TABLE {{CH_DB}}.fact_session_events ADD COLUMN IF NOT EXISTS excluded UInt8 DEFAULT 0;
ALTER TABLE {{CH_DB}}.fact_session_events ADD COLUMN IF NOT EXISTS event_hash String DEFAULT '';

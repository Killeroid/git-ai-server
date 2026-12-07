-- T14: notes are keyed by the commit SHA exactly as uploaded: 4 to 64 hex characters, either case, compared as exact
-- strings (SPECS NOT-005, NOT-006; notes-backend-spec 4.1). The seeded check in 0401 only allowed lowercase SHA-1 and
-- SHA-256 lengths (40 or 64); it is replaced by the wider rule (docs/questions/T14-q1.md).
-- NOT VALID then VALIDATE: adding the check does not scan the table under an exclusive lock.
ALTER TABLE notes DROP CONSTRAINT IF EXISTS notes_commit_sha_check;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'notes_commit_sha_hex' AND conrelid = 'notes'::regclass) THEN
    ALTER TABLE notes ADD CONSTRAINT notes_commit_sha_hex CHECK (commit_sha ~ '^[0-9a-fA-F]{4,64}$') NOT VALID;
  END IF;
END $$;
ALTER TABLE notes VALIDATE CONSTRAINT notes_commit_sha_hex;

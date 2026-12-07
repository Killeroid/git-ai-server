-- T14: cross-org note lookup (09 section 10 G34 item 6, G36 item 9; SPECS ORG-005, NOT-019).
-- A note is stored under the uploader's home org. It is readable for an org when it is that org's own note, or when
-- the commit is in `repo_commits` of that org; D9 precedence picks the winner across all such orgs. The functions are
-- SECURITY DEFINER and owned by the migrate login (the table owner), so they read other orgs' rows past row-level
-- security; the runtime login may only execute them.

-- The result row of note_for_commit. Every field is NOT NULL in the source tables, so `note_for_commit(...) IS NOT NULL`
-- is true exactly when a note was found.
DO $$ BEGIN
  CREATE TYPE note_hit AS (
    org_id uuid, commit_sha text, version int, content text, content_sha256 text,
    source text, parse_status text, created_at timestamptz, platform_created boolean);
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

-- D9: for a commit created by the platform a `server_reconcile` current version wins, else the newest current version
-- wins; ties go to the asking org's own note.
CREATE OR REPLACE FUNCTION note_for_commit(p_org uuid, p_sha text) RETURNS note_hit
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT n.org_id, n.commit_sha, n.current_version, n.content, n.content_sha256, COALESCE(v.source, 'client'), n.parse_status,
         COALESCE(v.created_at, n.created_at), plat.created_by_platform
  FROM notes n
  LEFT JOIN note_versions v ON v.org_id = n.org_id AND v.commit_sha = n.commit_sha AND v.version = n.current_version
  CROSS JOIN LATERAL (
    SELECT EXISTS (SELECT 1 FROM repo_commits rc
                   WHERE rc.org_id = p_org AND rc.commit_sha = p_sha AND rc.created_by_platform) AS created_by_platform
  ) plat
  WHERE n.commit_sha = p_sha
    AND (n.org_id = p_org
         OR EXISTS (SELECT 1 FROM repo_commits rc WHERE rc.org_id = p_org AND rc.commit_sha = p_sha))
  ORDER BY COALESCE(plat.created_by_platform AND v.source = 'server_reconcile', false) DESC, COALESCE(v.created_at, n.created_at) DESC,
           (n.org_id = p_org) DESC, n.org_id
  LIMIT 1
$$;

-- The AI line ranges and sessions of the note note_for_commit chooses (the chosen note may sit under another org).
CREATE OR REPLACE FUNCTION note_ranges_for_commit(p_org uuid, p_sha text)
RETURNS TABLE (file_path text, session_key text, start_line int, end_line int)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT r.file_path, r.session_key, r.start_line, r.end_line
  FROM note_for_commit(p_org, p_sha) h
  JOIN note_ranges r ON r.org_id = h.org_id AND r.commit_sha = h.commit_sha
  ORDER BY r.file_path, r.start_line, r.session_key
$$;

CREATE OR REPLACE FUNCTION note_sessions_for_commit(p_org uuid, p_sha text)
RETURNS TABLE (session_key text, agent text, model text, external_session_id text, human_author text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public, pg_temp AS $$
  SELECT s.session_key, s.agent, s.model, s.external_session_id, s.human_author
  FROM note_for_commit(p_org, p_sha) h
  JOIN note_sessions s ON s.org_id = h.org_id AND s.commit_sha = h.commit_sha
  ORDER BY s.session_key
$$;

REVOKE ALL ON FUNCTION note_for_commit(uuid, text), note_ranges_for_commit(uuid, text),
  note_sessions_for_commit(uuid, text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION note_for_commit(uuid, text), note_ranges_for_commit(uuid, text),
  note_sessions_for_commit(uuid, text) TO gitai_app_rw;

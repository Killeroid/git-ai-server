-- T35: Postgres side of ClickHouse's `dict_team` dictionary (09 section 10 G34 item 11, G49). One row per team with its
-- member count, so Cube can roll a team below `min_team_size` up to its nearest large-enough ancestor (PRV-009, D47).
-- Deliberately WITHOUT `security_invoker`: the view runs with its owner's rights so the deployment-wide dictionary login
-- sees every org without a grant on any base table; only `gitai_dict_reader` may read it. The api and worker never do.
CREATE OR REPLACE VIEW ch_dict_team AS
SELECT t.org_id, t.id, t.name, t.parent_team_id,
       (SELECT count(*) FROM team_members m WHERE m.team_id = t.id)::int AS member_count
FROM teams t;

REVOKE ALL ON ch_dict_team FROM gitai_app_rw;
GRANT SELECT ON ch_dict_team TO gitai_dict_reader;

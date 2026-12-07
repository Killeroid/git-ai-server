-- T35: the ClickHouse objects Cube reads (dictionaries `dict_team` and `dict_repo_production`, team roll-up views, session
-- and transcript views). Additive and idempotent (09 section 10 A8); every view carries DEFINER = CURRENT_USER SQL
-- SECURITY DEFINER (09 section 10.8 TS27). Cube never reads Postgres (D46, FCT-010): the two dictionaries are the only
-- link, through the read-only dictionary login (G23, G49).

-- Team names, parents and member counts, keyed by (org_id, id) (09 section 10 G34 item 11).
CREATE DICTIONARY IF NOT EXISTS {{CH_DB}}.dict_team (
  org_id UUID, id UUID, name String, parent_team_id Nullable(UUID), member_count UInt32
) PRIMARY KEY org_id, id
SOURCE(POSTGRESQL(host '{{PG_HOST}}' port {{PG_PORT}} user '{{PG_USER}}' password '{{PG_PASSWORD}}' db '{{PG_DB}}' table 'ch_dict_team'))
LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 240 MAX 300);

-- Whether a repo's production signal is configured (PRD-011, 09 section 10 E4): "not configured" is never zero.
CREATE DICTIONARY IF NOT EXISTS {{CH_DB}}.dict_repo_production (
  repo_id UUID, provider String, configured UInt8
) PRIMARY KEY repo_id
SOURCE(POSTGRESQL(host '{{PG_HOST}}' port {{PG_PORT}} user '{{PG_USER}}' password '{{PG_PASSWORD}}' db '{{PG_DB}}' table 'v_repo_production_status'))
LAYOUT(COMPLEX_KEY_HASHED()) LIFETIME(MIN 240 MAX 300);

-- One row per membership with the team the member is reported under: the team itself when it has at least `min_size`
-- members, else its nearest ancestor that does (at most 5 levels up), else NULL (PRV-009, D47, 09 section 10 G39 item 11).
CREATE OR REPLACE VIEW {{CH_DB}}.v_effective_team DEFINER = CURRENT_USER SQL SECURITY DEFINER AS
SELECT org_id, person_id, team_id, effective_team_id,
       if(isNull(effective_team_id), NULL, dictGetOrNull('{{CH_DB}}.dict_team', 'name', (org_id, ifNull(effective_team_id, toUUID('00000000-0000-0000-0000-000000000000'))))) AS effective_team_name
FROM (
  SELECT org_id, person_id, team_id,
         dictGetOrNull('{{CH_DB}}.dict_team', 'parent_team_id', (org_id, team_id)) AS p1,
         dictGetOrNull('{{CH_DB}}.dict_team', 'parent_team_id', (org_id, ifNull(p1, toUUID('00000000-0000-0000-0000-000000000000')))) AS p2,
         dictGetOrNull('{{CH_DB}}.dict_team', 'parent_team_id', (org_id, ifNull(p2, toUUID('00000000-0000-0000-0000-000000000000')))) AS p3,
         dictGetOrNull('{{CH_DB}}.dict_team', 'parent_team_id', (org_id, ifNull(p3, toUUID('00000000-0000-0000-0000-000000000000')))) AS p4,
         dictGetOrNull('{{CH_DB}}.dict_team', 'parent_team_id', (org_id, ifNull(p4, toUUID('00000000-0000-0000-0000-000000000000')))) AS p5,
         arrayFirstOrNull(
           t -> isNotNull(t) AND dictGetOrDefault('{{CH_DB}}.dict_team', 'member_count', (org_id, ifNull(t, toUUID('00000000-0000-0000-0000-000000000000'))), toUInt32(0)) >= {min_size:UInt32},
           [CAST(team_id AS Nullable(UUID)), p1, p2, p3, p4, p5]) AS effective_team_id
  FROM (SELECT org_id, person_id, arrayJoin(team_ids) AS team_id FROM {{CH_DB}}.dict_team_members)
);

-- One row per distinct (team, person) where the person is in the team or in a team up to 5 levels below it (DSH-014).
CREATE OR REPLACE VIEW {{CH_DB}}.v_team_subtree DEFINER = CURRENT_USER SQL SECURITY DEFINER AS
SELECT DISTINCT org_id, root_team_id, person_id
FROM (
  SELECT org_id, person_id,
         arrayJoin(arrayFilter(t -> isNotNull(t), [CAST(team_id AS Nullable(UUID)), p1, p2, p3, p4, p5])) AS root_team_id
  FROM (
    SELECT org_id, person_id, team_id,
           dictGetOrNull('{{CH_DB}}.dict_team', 'parent_team_id', (org_id, team_id)) AS p1,
           dictGetOrNull('{{CH_DB}}.dict_team', 'parent_team_id', (org_id, ifNull(p1, toUUID('00000000-0000-0000-0000-000000000000')))) AS p2,
           dictGetOrNull('{{CH_DB}}.dict_team', 'parent_team_id', (org_id, ifNull(p2, toUUID('00000000-0000-0000-0000-000000000000')))) AS p3,
           dictGetOrNull('{{CH_DB}}.dict_team', 'parent_team_id', (org_id, ifNull(p3, toUUID('00000000-0000-0000-0000-000000000000')))) AS p4,
           dictGetOrNull('{{CH_DB}}.dict_team', 'parent_team_id', (org_id, ifNull(p4, toUUID('00000000-0000-0000-0000-000000000000')))) AS p5
    FROM (SELECT org_id, person_id, arrayJoin(team_ids) AS team_id FROM {{CH_DB}}.dict_team_members)
  )
);

-- Helper for the Cube models (not a named contract object): `v_effective_team` with one row per person and reported team
-- (two memberships that roll up to the same team count once) and `team_rank` 1, 2, ... per person. A cube that joins it
-- repeats a person's rows once per team, so a query with no team dimension filters on `team_rank <= 1` (queryRewrite) and
-- counts every row once.
CREATE OR REPLACE VIEW {{CH_DB}}.v_person_team DEFINER = CURRENT_USER SQL SECURITY DEFINER AS
SELECT org_id, person_id, effective_team_id, effective_team_name,
       row_number() OVER (PARTITION BY org_id, person_id ORDER BY effective_team_id) AS team_rank
FROM (
  SELECT DISTINCT org_id, person_id, effective_team_id, effective_team_name
  FROM {{CH_DB}}.v_effective_team(min_size = {min_size:UInt32})
);

-- One row per git-ai session, from checkpoints (which carry the person) and transcript events. `parent_session_id` is
-- '' for a top-level session, never NULL (the CLI filters on it).
CREATE OR REPLACE VIEW {{CH_DB}}.v_sessions DEFINER = CURRENT_USER SQL SECURITY DEFINER AS
SELECT org_id, session_id,
       argMaxIf(external_session_id, ts, external_session_id != '') AS external_session_id,
       argMaxIf(person_id, ts, isNotNull(person_id)) AS person_id,
       argMax(agent, ts) AS agent,
       argMaxIf(repo_url, ts, repo_url != '') AS repo_url,
       argMaxIf(parent_session_id, ts, parent_session_id != '') AS parent_session_id,
       min(ts) AS start_time,
       max(ts) AS end_time
FROM (
  SELECT org_id, session_id, external_session_id, person_id, tool AS agent, repo_url, '' AS parent_session_id, checkpoint_ts AS ts
  FROM {{CH_DB}}.fact_checkpoint FINAL
  WHERE session_id != ''
  UNION ALL
  SELECT org_id, session_id, external_session_id, person_id, tool AS agent, repo_url, parent_session_id, event_ts AS ts
  FROM {{CH_DB}}.fact_session_events FINAL
  WHERE session_id != ''
)
GROUP BY org_id, session_id;

-- Lines per session at each stage. `org_id` is the repo's org for note-derived lines (09 section 10 G36 item 9):
-- committed = every noted commit; merged = landed AI lines of tracked and bot commits; production = merged lines whose
-- commit reached production; pr_opened = per PR the largest AI line count of any snapshot.
CREATE OR REPLACE VIEW {{CH_DB}}.v_session_lines DEFINER = CURRENT_USER SQL SECURITY DEFINER AS
SELECT org_id, session_id,
       sum(committed) AS committed_lines, sum(merged) AS merged_lines,
       sum(production) AS production_lines, sum(pr_opened) AS pr_opened_lines
FROM (
  SELECT c.org_id AS org_id, r.session_key AS session_id,
         sum(toInt64(r.end_line) - toInt64(r.start_line) + 1) AS committed,
         toInt64(0) AS merged, toInt64(0) AS production, toInt64(0) AS pr_opened
  FROM (SELECT commit_sha, session_key, start_line, end_line FROM {{CH_DB}}.note_ranges FINAL WHERE is_deleted = 0) AS r
  INNER JOIN (SELECT commit_sha, any(org_id) AS org_id FROM {{CH_DB}}.repo_commits FINAL WHERE is_deleted = 0 GROUP BY commit_sha) AS c
    ON c.commit_sha = r.commit_sha
  GROUP BY c.org_id, r.session_key
  UNION ALL
  SELECT org_id, session_key AS session_id, toInt64(0), sum(toInt64(lines)), toInt64(0), toInt64(0)
  FROM {{CH_DB}}.fact_landed_attribution FINAL
  WHERE origin_kind = 'ai' AND commit_class IN ('tracked', 'bot') AND session_key != ''
  GROUP BY org_id, session_key
  UNION ALL
  SELECT a.org_id, a.session_key AS session_id, toInt64(0), toInt64(0), sum(toInt64(a.lines)), toInt64(0)
  FROM {{CH_DB}}.fact_landed_attribution AS a FINAL
  INNER JOIN (SELECT org_id, repo_id, commit_sha FROM {{CH_DB}}.repo_commits FINAL WHERE is_deleted = 0 AND isNotNull(in_production_at)) AS c
    ON c.org_id = a.org_id AND c.repo_id = a.repo_id AND c.commit_sha = a.commit_sha
  WHERE a.origin_kind = 'ai' AND a.commit_class IN ('tracked', 'bot') AND a.session_key != ''
  GROUP BY a.org_id, a.session_key
  UNION ALL
  SELECT org_id, session_key AS session_id, toInt64(0), toInt64(0), toInt64(0), sum(peak)
  FROM (
    SELECT org_id, pr_id, session_key, toInt64(max(ai_lines)) AS peak
    FROM {{CH_DB}}.fact_pr_snapshot FINAL
    WHERE session_key != ''
    GROUP BY org_id, pr_id, session_key
  )
  GROUP BY org_id, session_key
)
GROUP BY org_id, session_id;

-- Transcript events in the CLI's shape. Claude Code lines (git-ai names the tool `claude`; OTel names it `claude_code`)
-- become one row per content item: `user_message` and `assistant_message` (the prose, as `git-ai analyze` documents),
-- `tool_call` (name, kind, target and input) and `tool_result` (the output, cut at 20,000 characters); other agents one
-- `raw` row per line; prompt-excluded rows (D25) one `excluded` row with no text. `owner_person_id` is the session's
-- owner (the queryRewrite rule reads it).
CREATE OR REPLACE VIEW {{CH_DB}}.v_normalized_events DEFINER = CURRENT_USER SQL SECURITY DEFINER AS
SELECT e.org_id AS org_id, e.session_id AS session_id, s.person_id AS owner_person_id,
       e.event_kind AS event_kind, e.tool_name AS tool, e.tool_kind AS tool_kind, e.model AS model, e.target AS target,
       e.text AS text, e.summary AS summary, e.tool_input AS tool_input, e.tool_output AS tool_output,
       e.event_ts AS event_time,
       row_number() OVER (PARTITION BY e.org_id, e.session_id ORDER BY e.event_ts, e.external_event_id, e.item_idx) AS output_seq
FROM (
  SELECT org_id, session_id, event_ts, external_event_id, item_idx,
         multiIf(excluded = 1, 'excluded', is_claude AND item_type = 'text' AND role = 'user', 'user_message',
                 is_claude AND item_type = 'text', 'assistant_message',
                 is_claude AND item_type = 'tool_use', 'tool_call', is_claude AND item_type = 'tool_result', 'tool_result', 'raw') AS event_kind,
         if(excluded = 1, NULL, if(is_claude AND item_type = 'tool_use', JSONExtractString(item, 'name'), NULL)) AS tool_name,
         if(excluded = 1 OR NOT (is_claude AND item_type = 'tool_use'), NULL,
            multiIf(JSONExtractString(item, 'name') = 'Bash', 'shell',
                    JSONExtractString(item, 'name') IN ('Read', 'Glob', 'Grep', 'LS', 'NotebookRead'), 'file_read',
                    JSONExtractString(item, 'name') IN ('Edit', 'MultiEdit', 'Write', 'NotebookEdit'), 'file_edit',
                    JSONExtractString(item, 'name') IN ('WebSearch', 'WebFetch'), 'web_search',
                    JSONExtractString(item, 'name') = 'Task', 'sub_agent',
                    startsWith(JSONExtractString(item, 'name'), 'mcp__'), 'mcp', 'other')) AS tool_kind,
         if(excluded = 1 OR NOT is_claude, NULL, nullIf(JSONExtractString(raw_json, 'message', 'model'), '')) AS model,
         if(excluded = 1 OR NOT (is_claude AND item_type = 'tool_use'), NULL, nullIf(JSONExtractString(item, 'input', 'file_path'), '')) AS target,
         multiIf(excluded = 1, NULL, is_claude AND item_type = 'text', JSONExtractString(item, 'text'),
                 is_claude AND item_type IN ('tool_use', 'tool_result'), NULL, raw_json) AS text,
         multiIf(excluded = 1, NULL, is_claude AND item_type = 'text', leftUTF8(JSONExtractString(item, 'text'), 200),
                 is_claude AND item_type = 'tool_use', leftUTF8(JSONExtractString(item, 'name'), 200),
                 is_claude AND item_type = 'tool_result', 'tool result', leftUTF8(raw_json, 200)) AS summary,
         if(excluded = 1 OR NOT (is_claude AND item_type = 'tool_use'), NULL, JSONExtractRaw(item, 'input')) AS tool_input,
         if(excluded = 1 OR NOT (is_claude AND item_type = 'tool_result'), NULL,
            leftUTF8(if(JSONType(item, 'content') = 'String', JSONExtractString(item, 'content'), JSONExtractRaw(item, 'content')), 20000)) AS tool_output
  FROM (
    SELECT org_id, session_id, event_ts, external_event_id, excluded, raw_json, is_claude, item, item_idx,
           JSONExtractString(item, 'type') AS item_type, JSONExtractString(raw_json, 'type') AS role
    FROM (
      SELECT org_id, session_id, event_ts, external_event_id, excluded, raw_json,
             tool IN ('claude', 'claude_code') AS is_claude,
             multiIf(
               excluded = 1 OR NOT (tool IN ('claude', 'claude_code')), ['{}'],
               JSONType(raw_json, 'message', 'content') = 'Array', JSONExtractArrayRaw(raw_json, 'message', 'content'),
               JSONType(raw_json, 'message', 'content') = 'String',
                 [concat('{"type":"text","text":', toJSONString(JSONExtractString(raw_json, 'message', 'content')), '}')],
               ['{}']) AS items
      FROM {{CH_DB}}.fact_session_events FINAL
    )
    ARRAY JOIN items AS item, arrayEnumerate(items) AS item_idx
  )
) AS e
LEFT JOIN {{CH_DB}}.v_sessions AS s ON s.org_id = e.org_id AND s.session_id = e.session_id;

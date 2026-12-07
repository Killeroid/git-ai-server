-- T35 hand-computed seed for org 11111111-1111-1111-1111-111111111111 (slug t35seed). Two sections, split by the marker
-- lines; the e2e test (tests/e2e/test_T35_cube.py) runs the postgres statements as the schema owner, then each
-- clickhouse statement over HTTP. A statement ends with a semicolon at the end of a line. `expected.json` has the values.
--
-- People: p1..p9 = aaaaaaaa-0000-0000-0000-00000000000N. Team A (6 members p1..p6), team B (3 members p7..p9, parent A).
-- Repo R1 3333...01 (production not configured); repo R2 3333...02 (a successful production deployment, so configured).
-- Landed commits (R1): C1 tracked p1 100 lines (60 AI, session S1), C2 tracked p2 50 lines (0 AI), C3 bot p7 40 lines (all AI),
-- C4 untracked p8 30 lines, C5 pending p1, C6 merge p2, C7 automation p3 (15 lines, no fact rows).
--   M01 = (60+40)/(100+50+40) = 0.526315789   M02 = 100   M03 = 3/4   M04 = 190/220   M05 = 1/3
-- Teams carry the idp group `dev:<name>`, which `POST /auth/dev-login` finds, so a test can sign in a person into them.
-- Repo R2 has one landed `automation` commit d1 (in production a day after it landed, so its lead time is 86400 s).
-- Sessions: S1 (claude, p1, external ext-s1), S2 (codex, p1), S3 (claude, p2, external ext-s3).
-- PR 7 on R1 (merged): peak 100, landed 70, so M14 = 30/100.
-- Cost: S1 OTel 1.20 and token usage 1.10 (one source: OTel), S2 token usage 0.50: M30 = 1.70.

-- ==== postgres ====
INSERT INTO orgs (id, name, slug) VALUES ('11111111-1111-1111-1111-111111111111', 'T35 seed', 't35seed') ON CONFLICT DO NOTHING;
INSERT INTO people (id, display_name, primary_email) VALUES
  ('aaaaaaaa-0000-0000-0000-000000000001', 'P1', 'p1@seed.test'), ('aaaaaaaa-0000-0000-0000-000000000002', 'P2', 'p2@seed.test'),
  ('aaaaaaaa-0000-0000-0000-000000000003', 'P3', 'p3@seed.test'), ('aaaaaaaa-0000-0000-0000-000000000004', 'P4', 'p4@seed.test'),
  ('aaaaaaaa-0000-0000-0000-000000000005', 'P5', 'p5@seed.test'), ('aaaaaaaa-0000-0000-0000-000000000006', 'P6', 'p6@seed.test'),
  ('aaaaaaaa-0000-0000-0000-000000000007', 'P7', 'p7@seed.test'), ('aaaaaaaa-0000-0000-0000-000000000008', 'P8', 'p8@seed.test'),
  ('aaaaaaaa-0000-0000-0000-000000000009', 'P9', 'p9@seed.test') ON CONFLICT DO NOTHING;
INSERT INTO org_memberships (org_id, person_id, role, role_source, is_home, home_source)
  SELECT '11111111-1111-1111-1111-111111111111', id, 'member', 'manual', true, 'manual' FROM people WHERE primary_email LIKE 'p_@seed.test' ON CONFLICT DO NOTHING;
INSERT INTO teams (id, org_id, name, idp_group_id, parent_team_id, source) VALUES
  ('7a000000-0000-0000-0000-00000000000a', '11111111-1111-1111-1111-111111111111', 'Team A', 'dev:Team A', NULL, 'manual') ON CONFLICT DO NOTHING;
INSERT INTO teams (id, org_id, name, idp_group_id, parent_team_id, source) VALUES
  ('7b000000-0000-0000-0000-00000000000b', '11111111-1111-1111-1111-111111111111', 'Team B', 'dev:Team B', '7a000000-0000-0000-0000-00000000000a', 'manual') ON CONFLICT DO NOTHING;
INSERT INTO team_members (org_id, team_id, person_id)
  SELECT '11111111-1111-1111-1111-111111111111', '7a000000-0000-0000-0000-00000000000a', id FROM people WHERE primary_email IN ('p1@seed.test', 'p2@seed.test', 'p3@seed.test', 'p4@seed.test', 'p5@seed.test', 'p6@seed.test') ON CONFLICT DO NOTHING;
INSERT INTO team_members (org_id, team_id, person_id)
  SELECT '11111111-1111-1111-1111-111111111111', '7b000000-0000-0000-0000-00000000000b', id FROM people WHERE primary_email IN ('p7@seed.test', 'p8@seed.test', 'p9@seed.test') ON CONFLICT DO NOTHING;
INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key) VALUES
  ('33333333-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', 'github', 't35-seed-1', 'acme/t35-seed', 'https://github.com/acme/t35-seed', 'https://github.com/acme/t35-seed'),
  ('33333333-0000-0000-0000-000000000002', '11111111-1111-1111-1111-111111111111', 'github', 't35-seed-2', 'acme/t35-prod', 'https://github.com/acme/t35-prod', 'https://github.com/acme/t35-prod') ON CONFLICT DO NOTHING;
INSERT INTO deployments (id, org_id, repo_id, provider, external_id, sha, environment, is_production, status, created_at, succeeded_at)
  VALUES ('44444444-0000-0000-0000-000000000001', '11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000002', 'github_deployments', 't35-d1', 'prodsha', 'production', true, 'success', now(), now()) ON CONFLICT DO NOTHING;

-- ==== clickhouse ====
INSERT INTO repo_commits (org_id, repo_id, commit_sha, author_email, author_person_id, authored_at, committed_at, parent_count, landed, landed_at, created_by_platform, tracking, tracking_source, bot_identity, in_production_at, first_pushed_at, updated_at, is_deleted) VALUES
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', 'c1', 'p1@seed.test', 'aaaaaaaa-0000-0000-0000-000000000001', now() - INTERVAL 5 DAY, now() - INTERVAL 5 DAY, 1, 1, now() - INTERVAL 5 DAY, 0, 'tracked', 'note', '', NULL, NULL, now(), 0),
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', 'c2', 'p2@seed.test', 'aaaaaaaa-0000-0000-0000-000000000002', now() - INTERVAL 5 DAY, now() - INTERVAL 5 DAY, 1, 1, now() - INTERVAL 5 DAY, 0, 'tracked', 'note', '', NULL, NULL, now(), 0),
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', 'c3', 'p7@seed.test', 'aaaaaaaa-0000-0000-0000-000000000007', now() - INTERVAL 4 DAY, now() - INTERVAL 4 DAY, 1, 1, now() - INTERVAL 4 DAY, 0, 'bot', 'identity', 'copilot', NULL, NULL, now(), 0),
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', 'c4', 'p8@seed.test', 'aaaaaaaa-0000-0000-0000-000000000008', now() - INTERVAL 4 DAY, now() - INTERVAL 4 DAY, 1, 1, now() - INTERVAL 4 DAY, 0, 'untracked', 'none', '', NULL, NULL, now(), 0),
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', 'c5', 'p1@seed.test', 'aaaaaaaa-0000-0000-0000-000000000001', now() - INTERVAL 1 HOUR, now() - INTERVAL 1 HOUR, 1, 1, now() - INTERVAL 1 HOUR, 0, 'pending', 'none', '', NULL, NULL, now(), 0),
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', 'c6', 'p2@seed.test', 'aaaaaaaa-0000-0000-0000-000000000002', now() - INTERVAL 3 DAY, now() - INTERVAL 3 DAY, 2, 1, now() - INTERVAL 3 DAY, 0, 'merge', 'none', '', NULL, NULL, now(), 0),
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', 'c7', 'dependabot@seed.test', 'aaaaaaaa-0000-0000-0000-000000000003', now() - INTERVAL 3 DAY, now() - INTERVAL 3 DAY, 1, 1, now() - INTERVAL 3 DAY, 0, 'automation', 'identity', '', NULL, NULL, now(), 0);
INSERT INTO fact_landed_attribution (org_id, repo_id, commit_sha, landed_at, pr_id, commit_class, author_person_id, origin_kind, session_key, agent, model, lines, sloc, computed_at) VALUES
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', 'c1', now() - INTERVAL 5 DAY, NULL, 'tracked', 'aaaaaaaa-0000-0000-0000-000000000001', 'ai', 's1', 'claude', 'claude-opus-4', 60, 60, now()),
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', 'c1', now() - INTERVAL 5 DAY, NULL, 'tracked', 'aaaaaaaa-0000-0000-0000-000000000001', 'human', '', '', '', 40, 40, now()),
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', 'c2', now() - INTERVAL 5 DAY, NULL, 'tracked', 'aaaaaaaa-0000-0000-0000-000000000002', 'human', '', '', '', 50, 50, now()),
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', 'c3', now() - INTERVAL 4 DAY, NULL, 'bot', 'aaaaaaaa-0000-0000-0000-000000000007', 'ai', '', 'copilot', '', 40, 40, now()),
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', 'c4', now() - INTERVAL 4 DAY, NULL, 'untracked', 'aaaaaaaa-0000-0000-0000-000000000008', 'untracked', '', '', '', 30, 30, now());
INSERT INTO fact_committed (org_id, event_ts, received_at, event_hash, person_id, author, repo_url, repo_id, commit_sha, base_commit_sha, branch, tool, model, human_additions, git_diff_added_lines, git_diff_deleted_lines, ai_additions, ai_accepted, git_ai_version) VALUES
  ('11111111-1111-1111-1111-111111111111', now() - INTERVAL 5 DAY, now(), 'h1', 'aaaaaaaa-0000-0000-0000-000000000001', 'p1', 'https://github.com/acme/t35-seed', '33333333-0000-0000-0000-000000000001', 'c1', '', 'main', 'all', '', 40, 100, 0, 60, 54, '1.7.7'),
  ('11111111-1111-1111-1111-111111111111', now() - INTERVAL 5 DAY, now(), 'h2', 'aaaaaaaa-0000-0000-0000-000000000002', 'p2', 'https://github.com/acme/t35-seed', '33333333-0000-0000-0000-000000000001', 'c2', '', 'main', 'all', '', 50, 50, 0, 0, 0, '1.7.7');
INSERT INTO note_sessions (org_id, commit_sha, session_key, agent, model, external_session_id, human_author, updated_at, is_deleted) VALUES
  ('11111111-1111-1111-1111-111111111111', 'c1', 's1', 'claude', 'claude-opus-4', 'ext-s1', '', now(), 0);
INSERT INTO note_ranges (org_id, commit_sha, file_path, session_key, start_line, end_line, updated_at, is_deleted) VALUES
  ('11111111-1111-1111-1111-111111111111', 'c1', 'src/a.py', 's1', 1, 60, now(), 0);
INSERT INTO fact_checkpoint (org_id, event_ts, received_at, event_hash, checkpoint_ts, person_id, author, repo_url, branch, base_commit_sha, session_id, external_session_id, trace_id, tool, model, file_path, kind, lines_added, lines_deleted, lines_added_sloc, lines_deleted_sloc, git_ai_version) VALUES
  ('11111111-1111-1111-1111-111111111111', now() - INTERVAL 6 DAY, now(), 'k1', now() - INTERVAL 6 DAY, 'aaaaaaaa-0000-0000-0000-000000000001', 'p1', 'https://github.com/acme/t35-seed', 'main', '', 's1', 'ext-s1', 't1', 'claude', 'claude-opus-4', 'src/a.py', 'ai_agent', 80, 10, 70, 8, '1.7.7'),
  ('11111111-1111-1111-1111-111111111111', now() - INTERVAL 6 DAY, now(), 'k2', now() - INTERVAL 6 DAY + INTERVAL 1 HOUR, 'aaaaaaaa-0000-0000-0000-000000000001', 'p1', 'https://github.com/acme/t35-seed', 'main', '', 's2', 'ext-s2', 't2', 'codex', 'gpt-5', 'src/b.py', 'ai_agent', 20, 0, 20, 0, '1.7.7'),
  ('11111111-1111-1111-1111-111111111111', now() - INTERVAL 7 DAY, now(), 'k3', now() - INTERVAL 7 DAY, 'aaaaaaaa-0000-0000-0000-000000000002', 'p2', 'https://github.com/acme/t35-seed', 'main', '', 's3', 'ext-s3', 't3', 'claude', 'claude-opus-4', 'src/c.py', 'ai_agent', 10, 0, 10, 0, '1.7.7'),
  ('11111111-1111-1111-1111-111111111111', now() - INTERVAL 7 DAY, now(), 'k4', now() - INTERVAL 7 DAY, 'aaaaaaaa-0000-0000-0000-000000000002', 'p2', 'https://github.com/acme/t35-seed', 'main', '', 's3', 'ext-s3', 't3', 'claude', 'claude-opus-4', 'src/d.py', 'human', 5, 0, 5, 0, '1.7.7');
INSERT INTO fact_token_usage (org_id, session_id, model, speed, bucket_ts, emitted_seq, received_at, person_id, tool, external_session_id, parent_session_id, repo_url, repo_id, pricing_catalog, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, total_tokens, reasoning_output_tokens, est_cost_micro_usd, message_count) VALUES
  ('11111111-1111-1111-1111-111111111111', 's1', 'claude-opus-4', 0, now() - INTERVAL 6 DAY, 1, now(), 'aaaaaaaa-0000-0000-0000-000000000001', 'claude', 'ext-s1', '', 'https://github.com/acme/t35-seed', NULL, 'x', 1000, 500, 200, 100, 1800, 0, 1100000, 3),
  ('11111111-1111-1111-1111-111111111111', 's2', 'gpt-5', 0, now() - INTERVAL 6 DAY, 1, now(), 'aaaaaaaa-0000-0000-0000-000000000001', 'codex', 'ext-s2', '', 'https://github.com/acme/t35-seed', NULL, 'x', 400, 300, 0, 0, 700, 50, 500000, 2);
INSERT INTO fact_cc_cost (org_id, ts, email, person_id, session_id, repo_url, tool, model, skill, plugin, mcp_server, cost_usd, input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens) VALUES
  ('11111111-1111-1111-1111-111111111111', now() - INTERVAL 6 DAY, 'p1@seed.test', NULL, 'ext-s1', '', 'claude_code', 'claude-opus-4', '', '', '', 1.20, 1000, 500, 200, 100);
INSERT INTO fact_active_time (org_id, ts, email, person_id, session_id, tool, type, seconds) VALUES
  ('11111111-1111-1111-1111-111111111111', now() - INTERVAL 6 DAY, 'p1@seed.test', NULL, 'ext-s1', 'claude_code', 'user', 600),
  ('11111111-1111-1111-1111-111111111111', now() - INTERVAL 7 DAY, 'p2@seed.test', NULL, 'ext-s3', 'claude_code', 'user', 120);
INSERT INTO fact_edit_decisions (org_id, ts, email, person_id, session_id, repo_url, tool, tool_name, decision, source, language, count) VALUES
  ('11111111-1111-1111-1111-111111111111', now() - INTERVAL 6 DAY, 'p1@seed.test', NULL, 'ext-s1', '', 'claude_code', 'Edit', 'accept', 'config', 'python', 8),
  ('11111111-1111-1111-1111-111111111111', now() - INTERVAL 6 DAY, 'p1@seed.test', NULL, 'ext-s1', '', 'claude_code', 'Edit', 'reject', 'config', 'python', 2);
INSERT INTO fact_pr (org_id, repo_id, pr_id, number, author_person_id, state, merge_method, draft_seconds, opened_at, first_commit_at, ready_for_review_at, first_review_at, approved_at, merged_at, closed_at, additions, deletions, ai_share_landed, ai_share_peak, review_rounds, ci_failures, ci_reruns, updated_at, landed_lines, landed_ai_lines) VALUES
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000007', 7, 'aaaaaaaa-0000-0000-0000-000000000001', 'merged', 'squash', 0, now() - INTERVAL 8 DAY, now() - INTERVAL 9 DAY, NULL, now() - INTERVAL 8 DAY + INTERVAL 2 HOUR, now() - INTERVAL 7 DAY, now() - INTERVAL 7 DAY, now() - INTERVAL 7 DAY, 300, 20, 0.7, 1.0, 2, 1, 0, now(), 100, 70);
INSERT INTO fact_pr_final (org_id, repo_id, pr_id, outcome, merge_method, closed_at, session_key, agent, model, peak_ai_lines, landed_ai_lines, rejected_ai_lines, landed_human_lines, computed_at) VALUES
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000007', 'merged', 'squash', now() - INTERVAL 7 DAY, 's1', 'claude', 'claude-opus-4', 100, 70, 30, 0, now()),
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000007', 'merged', 'squash', now() - INTERVAL 7 DAY, '', '', '', 0, 0, 0, 30, now());
INSERT INTO fact_pr_snapshot (org_id, repo_id, pr_id, head_sha, snapshot_at, session_key, agent, model, ai_lines, human_lines, untracked_lines) VALUES
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000007', 'h1', now() - INTERVAL 8 DAY, 's1', 'claude', 'claude-opus-4', 100, 0, 0),
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000001', '55555555-0000-0000-0000-000000000007', 'h2', now() - INTERVAL 7 DAY - INTERVAL 1 HOUR, 's1', 'claude', 'claude-opus-4', 70, 0, 0);
INSERT INTO org_memberships (org_id, person_id, updated_at, is_deleted) VALUES
  ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000001', now(), 0), ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000002', now(), 0),
  ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000003', now(), 0), ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000004', now(), 0),
  ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000005', now(), 0), ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000006', now(), 0),
  ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000007', now(), 0), ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000008', now(), 0),
  ('11111111-1111-1111-1111-111111111111', 'aaaaaaaa-0000-0000-0000-000000000009', now(), 0);
INSERT INTO repo_commits (org_id, repo_id, commit_sha, author_email, author_person_id, authored_at, committed_at, parent_count, landed, landed_at, created_by_platform, tracking, tracking_source, bot_identity, in_production_at, first_pushed_at, updated_at, is_deleted) VALUES
  ('11111111-1111-1111-1111-111111111111', '33333333-0000-0000-0000-000000000002', 'd1', 'p3@seed.test', 'aaaaaaaa-0000-0000-0000-000000000003', now() - INTERVAL 3 DAY, now() - INTERVAL 3 DAY, 1, 1, now() - INTERVAL 3 DAY, 0, 'automation', 'identity', '', now() - INTERVAL 2 DAY, NULL, now(), 0);
INSERT INTO fact_session_events (org_id, event_ts, received_at, person_id, session_id, external_session_id, parent_session_id, external_parent_session_id, tool, repo_url, event_key, external_event_id, external_parent_event_id, external_tool_use_id, trace_id, excluded, raw_json) VALUES
  ('11111111-1111-1111-1111-111111111111', now() - INTERVAL 6 DAY, now(), 'aaaaaaaa-0000-0000-0000-000000000001', 's1', 'ext-s1', '', '', 'claude', 'https://github.com/acme/t35-seed', 'e1', 'e1', '', '', '', 0, '{"type":"user","message":{"role":"user","content":"add a parser"}}'),
  ('11111111-1111-1111-1111-111111111111', now() - INTERVAL 6 DAY + INTERVAL 1 SECOND, now(), 'aaaaaaaa-0000-0000-0000-000000000001', 's1', 'ext-s1', '', '', 'claude', 'https://github.com/acme/t35-seed', 'e2', 'e2', '', '', '', 0, '{"type":"assistant","message":{"model":"claude-opus-4","content":[{"type":"text","text":"on it"},{"type":"tool_use","name":"Edit","input":{"file_path":"src/a.py"}}]}}');

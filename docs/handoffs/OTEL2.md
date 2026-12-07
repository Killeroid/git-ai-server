# OTEL2 hand-off

## Built
The OTel pipeline now matches the real Claude Code 2.1.331 recording (docs/otel-recording-findings.md; fixtures `tests/fixtures/otel/real/claude-code-2.1.331-*.jsonl`). No content text and no account identifier reaches `gitai.*`.

- `deploy/otel-collector/allowlist.json` and `config.yaml` (the keep_keys lists stay equal, `test_T18_allowlist_matches_config`):
  - resource: `service.name`, `service.version`, `gitai.org_id` (`app.version` never existed as a data-point attribute);
  - metrics: dropped `app.version`, `terminal.type`, `vcs.repository.url.full`; added `effort`, `query_source`, `start_type`, `speed`;
  - logs: dropped `app.version`, `terminal.type`; added `event.sequence`, `prompt.id`, `request_id`, `tool_use_id`, `cost_usd_micros`, `cache_creation_1h_tokens`, `cache_creation_5m_tokens`, `ttft_ms`, `effort`, `query_source`, `speed`, `decision_source`, `decision_type`, `tool_input_size_bytes`, `tool_result_size_bytes`;
  - traces: added `span.type` (the span name is not stored, so this is the only way to tell the spans apart), `success`, `stop_reason`; `user_prompt` stays dropped.
  - never allow-listed: `prompt`, `prompt_text`, `response`, `user_prompt` (the literal `<REDACTED>` with flags off, full text with flags on), `organization.id`, `user.account_uuid`, `user.account_id`, `user.id`, `anthropic.*`, `terminal.type`, `plugin.name`, `plugin_id_hash`, `message.uuid`, `client_request_id`, `classifier_verdict`, `permission_mode`, `tool_source`, `gen_ai.*`, `bash_argv0`.
- `config.yaml`: new processor `filter/claude_noise` (logs/claude_code, after the allow-list, before `transform/claude_identity`) drops `hook_*`, `plugin_*`, `mcp_server_connection`, `managed_settings_resolved` (also with a `claude_code.` prefix). Claude Code noise is dropped, not quarantined: quarantine is unfiltered and would keep plugin names. `validate.sh` passes for proxy, oidc and shared.
- `server/migrations/clickhouse/1811_otel_real_names_scrub.sql`: `ALTER TABLE ... MODIFY QUERY` of the seven `gitai_landing.mv_scrub_*` views with the new lists, `service.version` in the resource list, and the same noise pattern as the collector in the log view; each view gets `MODIFY DEFINER = CURRENT_USER SQL SECURITY DEFINER` again (checked on ClickHouse 25.8: MODIFY QUERY keeps the definer and the target table, the restatement makes a re-run prove it).
- `1812_otel_fact_no_repo.sql`: `MODIFY QUERY` of `mv_fact_edit_decisions`, `mv_fact_cc_cost_usd`, `mv_fact_cc_tokens` with `'' AS repo_url` (no fallback to `vcs.repository.url.full`). The column stays. Facts reach a repo only through `session_id`.
- 1813 was not needed (no key extension, see below). 1802 and 1804 are untouched.
- Decisions: `claude_code.lines_of_code.count` is NOT given a fact view: no metric in `docs/07-metrics.md` needs it (M30 reads `cost.usage`, M41 reads active time, tokens read `token.usage`). It still lands in `otel_metrics_sum`. `api_error` stays matched in both spellings (unconfirmed).
- README of the collector and `tests/fixtures/otel/NAMES.md` describe the real names.

## Point-key check (TS27 rule a)
Every allow-listed log attribute is in the frozen `PointKey` list of 1806 and every allow-listed metric attribute plus resource `service.version` is in the metrics key; no migration extended a key. A test parses 1806 and fails if the allow-list gains an attribute that is not in the frozen list (`the frozen PointKey lists`, `core/test/otel2_scrub.int.test.ts`). Spans are identified by trace and span id, so span attributes need no key.
Consequence to note: a log point stored before this deployment and re-sent after it carries the new attributes (`event.sequence`, `prompt.id`, `request_id`, `tool_use_id`, ...) and gets another key, so one resend across the deployment boundary can count once more. `app.version`, `terminal.type` and `vcs.repository.url.full` left the lists; only `vcs.repository.url.full` is in a key (empty from now on), so metric points of synthetic data that carried it would also re-key (the real client never sent it).

Correction (review): the deploy-boundary resend effect applies to metrics too: `service.version` (resource attribute) is now stored and is in the metrics PointKey, so a metric point stored before and re-sent after the deployment gets another key as well. `request_id`, `tool_use_id` (and `prompt.id`) are vendor-correlatable ids; they are kept for the table TTL (90 days).

## Out-of-list edit (granted by the coordinator)
`server/packages/worker/src/jobs/otel_source_discovery.ts` (T18's file) and `server/packages/worker/test/otel.int.test.ts`: the built-in `claude-code` row of `otel_sources` is now `ON CONFLICT (service_name) DO UPDATE SET allow_list = <current allowlist.json> WHERE allow_list IS DISTINCT FROM <current>`, so existing deployments get the new list (the OTL-014 replay reads it) and nothing else of the row (admin-edited fields, `updated_at` on a no-op run) changes. Test `discovery_refreshes_a_stale_claude_code_allow_list_and_nothing_else` seeds the old list plus an admin-edited `person_attribute`, runs discovery twice and checks the refresh and that the row is unchanged by the second run.

## Tested how
Written first (core test failed on the old code for the right reasons: old attribute lists kept `terminal.type`, `vcs.repository.url.full`, no `service.version`, noise events stored, fact `repo_url` filled; the pure e2e checks failed against the old allowlist.json and config.yaml). Commands and their output are in the PR block of the final report.
- `server/packages/core/test/otel2_scrub.int.test.ts` (ClickHouse): landing metric, log and trace rows shaped like the recording keep only the real non-content attributes and drop content and account attributes; noise events are not stored; a resent log point counts once under FINAL; fact views leave `repo_url` empty; every view has a definer; the migration files are repeatable (second `runClickhouse` applies nothing, re-running the 1811 and 1812 statements leaves every view definition identical); the allow-list against the frozen key lists.
- `tests/e2e/test_OTEL2_real_recording.py`: allow-list names exist in the real recording or are documented as unconfirmed (`speed` on metrics; `status_code`, `error`, `attempt` on logs); no content or account attribute is allow-listed; the fact views read metric names the client sends; log names carry no prefix; the collector noise pattern equals the view's and drops exactly the six recorded noise events; `service.version` is kept in all three collector pipelines and the seven views; the stack tests post the recording as recorded (flags off and on mixed: `<REDACTED>` and `FAKE-TEXT-*`) and a planted variant (sentinel text in prompt, response, user_prompt, tool_input and tool_content attributes, log bodies, span names, scope names and resource attributes) and scan every column of every `gitai.otel_*` and fact table (through `tuple(*)`) for the sentinels, `<REDACTED>`, `FAKE-TEXT-` and the value of every account and content attribute of the recording; facts for tokens (all four types), cost, active time (user, cli) and edit decisions equal what the fixture adds up to, per session, with empty `repo_url`, the lower-cased email and the org stamp; the recording posted twice with other requests in between changes no fact.
- Existing tests updated only to follow the real names: `test_T18_scrub_migration_lists_match_allowlist` reads 1811 (the current lists; 1804 keeps the first), `test_T18_edit_decisions...` expects `repo_url == ""`, `test_T18_hostile_allowlisted_values_are_dropped` injects the hostile value into `effort` instead of `app.version` and now asserts the set of stored values is exactly `{""}`. `test_T18_unmerged_identical_repost_counts_once` is untouched and passes.

## Deviations
- The synthetic fixtures stay (shapes the recording lacks: an `api_error`, accept and reject decisions). Only the real ones decide names.
- `speed` is allow-listed for metrics although no data point of the scrubbed recording carries it (findings item 3 lists it; the api_request log and the llm_request span do). Kept because it is a series dimension already in the frozen metrics key; documented as unconfirmed in the allow-list test.
- Traces get only `span.type`, `success`, `stop_reason` beyond the old list; the other span attributes (`gen_ai.*`, `ttft_ms`, token counts) duplicate the log events or are not needed by any metric.

## Contract gaps and questions
- docs/questions/OTEL2-q1.md: SPECS.md still names OTel `vcs.repository.url.full` in the `repo_url` resolution requirement; the client never sends it. Proposed amendments listed there.
- docs/questions/OTEL1-q1.md (earlier) still open: the 09 section 3.4 amendment for the engines and keys.

## Follow-ups
- Planning: write the OTEL2-q1 amendment (SPECS.md `repo_url` requirement, 09 section 3.4 note that OTel fact `repo_url` is always empty).
- T35 and T50: join `fact_cc_cost`, `fact_active_time`, `fact_edit_decisions` to repos through `session_id` only; read with `FINAL`; never group by `repo_url` of these facts. If a lines-of-code metric is wanted, add a fact view over `claude_code.lines_of_code.count` (definer required).
- T42 (Helm) and T02 (compose): the collector image needs nothing new (the `filter` processor is in contrib 0.120.0, `validate.sh` passed); the collector config files are the only change. Deployment order: run `api migrate` before or with the new collector config. If the new collector runs before 1811, the old scrub view still keeps the old lists and drops `service.version` and the new attributes; if 1811 runs before the new collector, nothing breaks (the views just see fewer attributes until the config rolls out).
- T43/T41: nothing new (no new table).
- A later task drops the 11 `_pre_otel1` tables (OTEL1 follow-up, unchanged).

## Notes for the integrator
- `docs/otel-recording-findings.md` item 8 says tool content never appeared in an attribute; the planted-variant test would catch it if a later client version sent it under an allow-listed key name only if the value passes the single-token filter; free text never does (spaces are dropped by the scrub regex).
- The local worktree lacked the native addon: the built `gitai-native.darwin-arm64.node` was copied from the main checkout (git-ignored, not committed) so `api migrate` and `task test:integration` run.

## Review notes
None addressed to OTEL2.

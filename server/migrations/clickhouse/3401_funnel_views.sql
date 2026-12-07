-- T34: funnel stage 3, review rejection (07 M14 = sum(rejected_ai_lines) / sum(peak_ai_lines) over this view).
-- One row per PR and AI session; the '' row that carries the human lines is left out. FINAL because `fact_pr_final` is a
-- ReplacingMergeTree (09 section 10 C2). DEFINER = CURRENT_USER as every view created after CHU1 (09 section 10.8 TS27).
CREATE OR REPLACE VIEW {{CH_DB}}.v_pr_review_rejection DEFINER = CURRENT_USER SQL SECURITY DEFINER AS
SELECT org_id, repo_id, pr_id, outcome, merge_method, closed_at, session_key, agent, model,
       peak_ai_lines, landed_ai_lines, rejected_ai_lines
FROM {{CH_DB}}.fact_pr_final FINAL
WHERE session_key != '';

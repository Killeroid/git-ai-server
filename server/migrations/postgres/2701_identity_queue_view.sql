-- T27: the admin identity queue (09 section 10 G36 item 12, G39 item 5, GH-038).
-- Lists each unlinked human GitHub login and each unowned email once per org whose data contains it.
-- security_invoker: row-level security of the joined org tables applies to the caller, so a query inside
-- `withOrg` sees only that org's activity (the view's owner would bypass it).
CREATE OR REPLACE VIEW v_identity_queue WITH (security_invoker = true) AS
SELECT DISTINCT 'github_login' AS kind, a.org_id, ga.github_user_id::text AS key, ga.login AS label,
       ga.updated_at AS seen_at
  FROM github_accounts ga
  JOIN (SELECT org_id, author_github_user_id AS uid FROM pull_requests
        UNION SELECT org_id, reviewer_github_user_id FROM pr_reviews
        UNION SELECT org_id, author_github_user_id FROM pr_review_comments
        UNION SELECT org_id, pusher_github_user_id FROM pushes) a ON a.uid = ga.github_user_id
 WHERE ga.person_id IS NULL AND ga.login NOT LIKE '%[bot]'
UNION ALL
SELECT DISTINCT 'email', c.org_id, pe.email, pe.email, pe.updated_at
  FROM person_emails pe
  JOIN (SELECT org_id, author_email AS email FROM repo_commits
        UNION SELECT org_id, committer_email FROM repo_commits) c ON c.email = pe.email
 WHERE pe.person_id IS NULL;

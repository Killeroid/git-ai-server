# Re-run reconciliation for a PR

## When to use
- A merged PR (squash or rebase) shows wrong or missing attribution, because the reconcile job failed, was parked too long, or ran before the
  needed notes arrived, and waiting for the 15-minute sweep did not fix it.
- Do not use it for open PRs: a new push (`synchronize`) re-runs reconciliation by itself.

## Prerequisites
- `psql` access as the schema owner, see [README](README.md). Know the repository's `full_name` and the PR number.
- The worker is running (`kubectl -n $NS get statefulset worker`).

## Steps
1. Find the PR and its org:
   ```sql
   SELECT p.id AS pr_id, p.org_id, p.state, p.merge_method, p.merge_commit_sha
   FROM pull_requests p JOIN repos r ON r.id = p.repo_id
   WHERE r.full_name = '<owner>/<repo>' AND p.number = <number>;
   ```
2. Enqueue the reconciliation (09 section 6.2: `reconcile_merge {pr_id}`, dedupe key `rmerge:{pr_id}`). Nothing happens if the same job is
   already queued, running or parked: the insert returns no row, so look at that job instead (step 3).
   ```sql
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   VALUES (gen_random_uuid(), '<org_id>', 'reconcile_merge', jsonb_build_object('pr_id', '<pr_id>'), 'rmerge:<pr_id>')
   ON CONFLICT DO NOTHING
   RETURNING id;
   ```
3. Watch it (repeat until `status` is `done`; `parked` with `waiting_on` set means it waits for a note, see Verify):
   ```sql
   SELECT id, status, attempts, waiting_on, last_error FROM jobs
   WHERE kind = 'reconcile_merge' AND dedupe_key = 'rmerge:<pr_id>' ORDER BY created_at DESC LIMIT 3;
   ```
4. Check that notes exist for the commits that landed:
   ```sql
   SELECT l.commit_sha, n.current_version, n.parse_status
   FROM pr_landed_commits l LEFT JOIN notes n ON n.org_id = l.org_id AND n.commit_sha = l.commit_sha
   WHERE l.pr_id = '<pr_id>' ORDER BY l.commit_sha;
   ```
   Every row needs a note with `parse_status` `ok` (or `legacy`). A row with no note was not produced yet by reconciliation or never uploaded:
   go back to step 3 and read `last_error`.
5. Enqueue the attribution fact for every landed commit, then the PR's final record (dedupe keys `attr:{repo_id}:{commit_sha}` and `final:{pr_id}`):
   ```sql
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   SELECT gen_random_uuid(), p.org_id, 'attribution_fact', jsonb_build_object('repo_id', p.repo_id, 'commit_sha', l.commit_sha),
          'attr:' || p.repo_id || ':' || l.commit_sha
   FROM pr_landed_commits l JOIN pull_requests p ON p.id = l.pr_id WHERE l.pr_id = '<pr_id>'
   ON CONFLICT DO NOTHING;
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   VALUES (gen_random_uuid(), '<org_id>', 'pr_final', jsonb_build_object('pr_id', '<pr_id>'), 'final:<pr_id>')
   ON CONFLICT DO NOTHING;
   ```

## Verify
- All four kinds of job above are `done`:
  ```sql
  SELECT kind, status, count(*) FROM jobs
  WHERE created_at > now() - interval '1 hour' AND payload ->> 'pr_id' = '<pr_id>' GROUP BY kind, status;
  ```
- In ClickHouse the PR has a final row (`chq` from the [README](README.md)):
  ```sh
  chq --query "SELECT pr_id, count() FROM gitai.fact_pr_final FINAL WHERE pr_id = toUUID('<pr_id>') GROUP BY pr_id"
  ```
- The dashboard shows the PR with its attribution (allow the 2-minute `facts_sync` for the Postgres copies).

Run in compose: the SQL of steps 1 to 5 and the verification query (`gitai-t43-postgres-1`), and the ClickHouse query. The
`kubectl` check is a cluster command and has not been run.

## Rollback
Nothing to undo: every job is idempotent (a second run changes nothing), and a wrong enqueue is cancelled with
`UPDATE jobs SET status = 'failed', last_error = 'cancelled by operator' WHERE id = '<job id>' AND status = 'queued';`.

# Replay GitHub webhooks

## When to use
- GitHub deliveries were stored but their jobs failed or were purged (for example the worker was down and jobs reached `failed`), or GitHub could not deliver
  during an api outage (the App's "Recent Deliveries" page shows failures).
- A restore of Postgres or ClickHouse lost the effects of deliveries received after the backup time (then also read [restore-postgres.md](restore-postgres.md)
  or [restore-clickhouse.md](restore-clickhouse.md)).

## Prerequisites
- `psql` access as the schema owner ([README](README.md)). Owner access to the GitHub App for path B.
- Know the time window: from the start of the problem to now.

## Steps

### Path A: the delivery is still in `webhook_deliveries` (kept 14 days, then deleted by `retention_enforce`)
1. See what is there for the window:
   ```sql
   SELECT event, action, count(*) FROM webhook_deliveries
   WHERE received_at BETWEEN '<from>' AND '<to>' GROUP BY event, action ORDER BY 1, 2;
   ```
2. Re-enqueue the job each event maps to (09 section 6.3). The payload is `{delivery_id}` (GitHub's delivery id, column `delivery_id`) and the dedupe key is
   `delivery:{delivery_id}`, so a delivery whose job is still queued or running is skipped, and a finished job is queued again (the handlers are idempotent).
   ```sql
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   SELECT gen_random_uuid(), d.org_id,
          CASE d.event
            WHEN 'push' THEN 'push_record'
            WHEN 'pull_request' THEN 'pr_upsert'
            WHEN 'pull_request_review' THEN 'review_upsert'
            WHEN 'pull_request_review_comment' THEN 'review_comment_upsert'
            WHEN 'pull_request_review_thread' THEN 'review_comment_upsert'
            WHEN 'check_suite' THEN 'check_upsert'
            WHEN 'check_run' THEN 'check_upsert'
            WHEN 'workflow_run' THEN 'check_upsert'
            WHEN 'deployment' THEN 'deployment_upsert'
            WHEN 'deployment_status' THEN 'deployment_upsert'
          END,
          jsonb_build_object('delivery_id', d.delivery_id), 'delivery:' || d.delivery_id
   FROM webhook_deliveries d
   WHERE d.received_at BETWEEN '<from>' AND '<to>'
     AND d.event IN ('push', 'pull_request', 'pull_request_review', 'pull_request_review_comment', 'pull_request_review_thread',
                     'check_suite', 'check_run', 'workflow_run', 'deployment', 'deployment_status')
   ORDER BY d.received_at
   ON CONFLICT DO NOTHING;
   ```
   Add `AND d.org_id = '<org id>'` to limit it to one org.
3. Installation, repository and membership events are not jobs of their own. Re-run their effect:
   ```sql
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   SELECT gen_random_uuid(), r.org_id, 'repo_sync', jsonb_build_object('repo_id', r.id), 'repo_sync:' || r.id FROM repos r WHERE r.active
   ON CONFLICT DO NOTHING;
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   SELECT gen_random_uuid(), o.id, 'identity_sync', jsonb_build_object('scope', 'all'), 'identity:all' FROM orgs o
   ON CONFLICT DO NOTHING;
   ```

### Path B: older than 14 days, or never stored
4. For recent failures (GitHub keeps deliveries for 3 days): App settings, "Advanced", "Recent Deliveries", filter on failed, "Redeliver" each. The endpoint answers 202 and path A applies to what it stored.
5. For anything older, backfill from GitHub's current state instead of the lost events. For each repository of the window:
   ```sql
   INSERT INTO jobs (id, org_id, kind, payload, dedupe_key)
   SELECT gen_random_uuid(), r.org_id, 'github_backfill',
          jsonb_build_object('repo_id', r.id, 'since', '<rfc3339 start of the gap>'), 'backfill:' || r.id
   FROM repos r WHERE r.active AND r.full_name = '<owner>/<repo>'
   ON CONFLICT DO NOTHING
   RETURNING id;
   ```
   Omit the `full_name` filter for every active repository (large: check `SELECT count(*) FROM repos WHERE active` first; the backfill is rate limited by GitHub and retries by itself).

## Verify
- The jobs finish: `SELECT kind, status, count(*) FROM jobs WHERE created_at > now() - interval '1 hour' GROUP BY kind, status;` shows `done` growing and no `failed`.
  A `failed` row explains itself in `last_error`; a `parked` row waits for a note and is woken by the sweep.
- The PRs of the window exist: `SELECT count(*) FROM pull_requests WHERE gh_updated_at BETWEEN '<from>' AND '<to>';` matches what GitHub shows.

Run in compose: every SQL statement above (against `gitai-t43-postgres-1`). The GitHub UI steps need GitHub and have not been run.

## Rollback
The jobs only upsert. If a replay enqueued too much, cancel what has not started:
`UPDATE jobs SET status = 'failed', last_error = 'cancelled by operator' WHERE status = 'queued' AND created_at > '<time of your insert>' AND kind IN ('pr_upsert', 'push_record', 'review_upsert', 'review_comment_upsert', 'check_upsert', 'deployment_upsert', 'github_backfill');`

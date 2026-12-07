-- T38: whether a repo's production signal is configured (PRD-011, SPECS 14.4), read by T35's `dict_repo_production`
-- (09 section 10 E4). A repo is configured when a successful production deployment exists from its effective provider
-- (its own `repo_production_config` row, else the org default row, else `github_deployments`); until then dashboards show
-- "not configured", never zero.
-- Deliberately WITHOUT `security_invoker` (09 section 10 G39 item 5, G49): the view runs with its owner's rights so the
-- deployment-wide dictionary login sees every org without a grant on any base table. The api and worker never read it.
CREATE OR REPLACE VIEW v_repo_production_status AS
SELECT r.org_id, r.id AS repo_id,
       COALESCE(rc.provider, oc.provider, 'github_deployments') AS provider,
       EXISTS (SELECT 1 FROM deployments d
               WHERE d.org_id = r.org_id AND d.repo_id = r.id AND d.is_production
                 AND d.succeeded_at IS NOT NULL
                 AND d.provider = COALESCE(rc.provider, oc.provider, 'github_deployments')) AS configured
FROM repos r
LEFT JOIN repo_production_config rc ON rc.org_id = r.org_id AND rc.repo_id = r.id
LEFT JOIN repo_production_config oc ON oc.org_id = r.org_id AND oc.repo_id IS NULL;

REVOKE ALL ON v_repo_production_status FROM gitai_app_rw;
GRANT SELECT ON v_repo_production_status TO gitai_dict_reader;

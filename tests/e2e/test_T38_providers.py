"""T38 e2e: the production providers `release_tag`, `branch` and `api` through the full stack.

Implements PRD-002, PRD-004, PRD-005, PRD-006, PRD-007, PRD-008, PRD-011. Every test builds its own alpha history
(C1 to C3 landed, C1 with 12 AI lines, reusing T29's helper), sets the repo's `repo_production_config` row by SQL (the
admin API is T40's) and removes it at the end. The remote is edited as a bare repository (tags, branches) before it is
handed to the worker; the push webhooks are then posted by hand, as GitHub would send them.
"""

import subprocess
from uuid import uuid4

import test_T29_production as t29

ZERO = "0" * 40
IDENTITY = [
    "-c",
    "user.name=t38",
    "-c",
    "user.email=t38@acme.test",
    "-c",
    "safe.directory=*",
]


def build(
    dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
):
    """T29's history on alpha; returns (alpha, c1, c2, c3, remote)."""
    remotes = []

    def spy(full_name):
        remotes.append(bare_remote(full_name))
        return remotes[-1]

    alpha, c1, c2, c3 = t29.history(
        dev_user, fake_agent, spy, github_webhook, pg_query, ch_query, wait_for
    )
    return alpha, c1, c2, c3, remotes[0]


def git_remote(remote, *args):
    """Run git on the bare remote as the runner (root), then give the files back to the worker."""
    result = subprocess.run(
        ["git", *IDENTITY, "--git-dir", remote.path, *args],
        check=True,
        capture_output=True,
        text=True,
    )
    t29.hand_to_worker(remote.path)
    return result.stdout.strip()


def configure(pg_query, alpha, provider, params="{}"):
    pg_query(
        "INSERT INTO repo_production_config (id, org_id, repo_id, provider, params) "
        "VALUES (gen_random_uuid(), %s, %s, %s, %s::jsonb)",
        (alpha["org_id"], alpha["id"], provider, params),
    )


def unconfigure(pg_query, alpha):
    pg_query("DELETE FROM repo_production_config WHERE repo_id = %s", (alpha["id"],))


def push_event(github_webhook, ref, after, when, fixture="alpha_tag_v1.json"):
    response = github_webhook(
        "push",
        fixture,
        patch={
            "ref": ref,
            "before": ZERO,
            "after": after,
            "created": True,
            "deleted": False,
            "forced": False,
            "commits": [],
            "head_commit": None if "tags" in ref else {"id": after},
            "repository": {"pushed_at": when},
        },
        delivery_id=f"t38-{uuid4().hex}",
    )
    assert response.status_code == 202, response.text


def deployments(pg_query, alpha, provider):
    return pg_query(
        "SELECT id::text AS id, external_id, sha, ref, environment, is_production, succeeded_at "
        "FROM deployments WHERE repo_id = %s AND provider = %s ORDER BY created_at, id",
        (alpha["id"], provider),
    )


def wait_deployment(pg_query, wait_for, alpha, provider, external_id=None, sha=None):
    def found():
        rows = [
            r
            for r in deployments(pg_query, alpha, provider)
            if external_id in (None, r["external_id"]) and sha in (None, r["sha"])
        ]
        return rows[0] if rows else None

    return wait_for(
        found, timeout=90, message=f"a {provider} deployment {external_id or ''}"
    )


def marked_at(pg_query, alpha, shas):
    return t29.marks(pg_query, alpha, shas)


def test_T38_release_tag(
    dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
):
    """PRD-004, PRD-006, PRD-008: an annotated tag `v1.0.0-<id>` at C2 marks C1 and C2 (peeled to the commit); `nightly-5`
    matches nothing; the same tag push delivered again changes nothing."""
    alpha, c1, c2, c3, remote = build(
        dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
    )
    when, _ = t29.times()
    tag = f"v1.0.0-{uuid4().hex[:8]}"  # alpha is shared: a tag name makes one deployment per repo
    nightly = f"nightly-{uuid4().hex[:8]}"
    configure(pg_query, alpha, "release_tag", '{"tag_pattern": "v*"}')
    try:
        git_remote(remote, "tag", "-a", "-m", "release", tag, c2)
        git_remote(remote, "tag", nightly, c3)
        tag_object = git_remote(remote, "rev-parse", tag)
        assert (
            tag_object != c2
        )  # annotated: the webhook carries the tag object, not the commit
        push_event(github_webhook, f"refs/tags/{nightly}", c3, when)
        push_event(github_webhook, f"refs/tags/{tag}", tag_object, when)
        deployment = wait_deployment(pg_query, wait_for, alpha, "release_tag", tag)
        assert deployment["sha"] == c2
        assert deployment["ref"] == f"refs/tags/{tag}"
        assert deployment["environment"] == "production" and deployment["is_production"]
        t29.wait_mark_done(pg_query, wait_for, deployment["id"])
        got = marked_at(pg_query, alpha, [c1, c2, c3])
        assert got[c1] == t29._when(when) and got[c2] == t29._when(when)
        assert got[c3] is None
        assert t29.counts(pg_query, deployment["id"]) == (2, 12)
        # the push is a no-op the second time
        push_event(github_webhook, f"refs/tags/{tag}", tag_object, when)
        wait_for(
            lambda: (
                pg_query(
                    "SELECT count(*) AS n FROM jobs WHERE kind = 'push_record' AND org_id = %s "
                    "AND status NOT IN ('done', 'failed')",
                    (alpha["org_id"],),
                )[0]["n"]
                == 0
            ),
            timeout=60,
            message="the repeated push was processed",
        )
        # all three pushes are processed: the tag that does not match made no deployment, the repeat made none
        made = [d["external_id"] for d in deployments(pg_query, alpha, "release_tag")]
        assert made.count(tag) == 1 and nightly not in made
        # a repeat may queue the (idempotent) marking again once the first run is finished: it must change nothing
        wait_for(
            lambda: all(
                r["status"] == "done" for r in t29.mark_job(pg_query, deployment["id"])
            ),
            timeout=120,
            message="every production_mark run finished",
        )
        assert t29.counts(pg_query, deployment["id"]) == (2, 12)
        assert marked_at(pg_query, alpha, [c1, c2, c3]) == got
    finally:
        unconfigure(pg_query, alpha)


def test_T38_branch(
    dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
):
    """PRD-005, PRD-006: a push of C3 to the production branch `release` marks C1 to C3; a push to another branch
    makes no deployment."""
    alpha, c1, c2, c3, remote = build(
        dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
    )
    when, _ = t29.times()
    configure(pg_query, alpha, "branch", '{"branch": "release"}')
    try:
        git_remote(remote, "update-ref", "refs/heads/release", c3)
        git_remote(remote, "update-ref", "refs/heads/staging", c2)
        push_event(
            github_webhook, "refs/heads/staging", c2, when, fixture="alpha_main.json"
        )
        push_event(
            github_webhook, "refs/heads/release", c3, when, fixture="alpha_main.json"
        )
        deployment = wait_deployment(pg_query, wait_for, alpha, "branch", sha=c3)
        assert deployment["sha"] == c3
        assert deployment["ref"] == "refs/heads/release"
        t29.wait_mark_done(pg_query, wait_for, deployment["id"])
        got = marked_at(pg_query, alpha, [c1, c2, c3])
        assert set(got.values()) == {t29._when(when)}
        assert t29.counts(pg_query, deployment["id"]) == (3, 12)
        assert [d["sha"] for d in deployments(pg_query, alpha, "branch")].count(c3) == 1
        assert c2 not in [d["sha"] for d in deployments(pg_query, alpha, "branch")]
    finally:
        unconfigure(pg_query, alpha)


def test_T38_api(
    stack,
    dev_user,
    fake_agent,
    bare_remote,
    github_webhook,
    pg_query,
    ch_query,
    wait_for,
):
    """PRD-007, PRD-008, PRD-011: a CD pipeline posts C3 with a service key: C1 to C3 are marked, a repeat is a 200
    with the same id, and the status view says the repo is configured."""
    alpha, c1, c2, c3, _remote = build(
        dev_user, fake_agent, bare_remote, github_webhook, pg_query, ch_query, wait_for
    )
    when, _ = t29.times()
    configure(pg_query, alpha, "api")
    try:
        made = stack.session("admin@acme.test", role="admin").post(
            "/v1/api-keys",
            json={
                "name": f"cd-{uuid4().hex[:6]}",
                "principal_type": "service",
                "scopes": ["deployments:write"],
            },
        )
        assert made.status_code == 201, made.text
        headers = {"x-api-key": made.json()["key"]}
        call = {"repo": "acme/alpha", "sha": c3, "at": when, "id": f"run-{uuid4().hex}"}
        assert (
            stack.post(
                "/v1/deployments", json={**call, "sha": "abc"}, headers=headers
            ).status_code
            == 400
        )
        assert stack.post("/v1/deployments", json=call).status_code == 401
        first = stack.post("/v1/deployments", json=call, headers=headers)
        assert first.status_code == 201, first.text
        deployment_id = first.json()["deployment_id"]
        assert first.json()["marking"] is True
        again = stack.post("/v1/deployments", json=call, headers=headers)
        assert again.status_code == 200
        assert again.json()["deployment_id"] == deployment_id
        t29.wait_mark_done(pg_query, wait_for, deployment_id)
        got = marked_at(pg_query, alpha, [c1, c2, c3])
        assert set(got.values()) == {t29._when(when)}
        assert t29.counts(pg_query, deployment_id) == (3, 12)
        status = pg_query(
            "SELECT provider, configured FROM v_repo_production_status WHERE repo_id = %s",
            (alpha["id"],),
        )
        assert status == [{"provider": "api", "configured": True}]
    finally:
        unconfigure(pg_query, alpha)


def test_T38_not_configured(stack, pg_query):
    """PRD-011: a repo with no config and no deployment is `github_deployments` and not configured; a configured
    provider with no successful production deployment yet is still not configured."""
    org_id = pg_query("SELECT id::text AS id FROM orgs WHERE is_default")[0]["id"]
    repo = pg_query("SELECT gen_random_uuid()::text AS id")[0]["id"]
    url = f"https://github.com/acme/t38-{repo}"
    pg_query(
        "INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key) "
        "VALUES (%s, %s, 'github', %s, %s, %s, %s)",
        (repo, org_id, f"t38-{repo}", f"acme/t38-{repo}", url, url),
    )
    try:
        query = "SELECT provider, configured FROM v_repo_production_status WHERE repo_id = %s"
        assert pg_query(query, (repo,)) == [
            {"provider": "github_deployments", "configured": False}
        ]
        pg_query(
            "INSERT INTO repo_production_config (id, org_id, repo_id, provider) "
            "VALUES (gen_random_uuid(), %s, %s, 'api')",
            (org_id, repo),
        )
        assert pg_query(query, (repo,)) == [{"provider": "api", "configured": False}]
    finally:
        pg_query("DELETE FROM repos WHERE id = %s", (repo,))

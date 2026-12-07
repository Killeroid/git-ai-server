"""T34 e2e: PR snapshots, PR final and the review-rejection funnel through the full stack with the stock pinned git-ai.

Implements FUN-001 to FUN-009, MET-021 (the `fact_pr_final` data and view), NFR-004 (the snapshot runs on a real
mirror). Alice's agent writes AI lines into a PR; GitHub's merge is simulated in a "platform" clone with plain git
(no git-ai), pushed to `main` and announced with the `push` and `pull_request` fixtures, as in the T33 e2e. The
worker's `pr_snapshot` and `pr_final` jobs write ClickHouse `fact_pr_snapshot` and `fact_pr_final` and the PR share
columns of `pull_requests`. Every test has its own PR number, people and history; the stack is shared.
"""

import json
import time
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from test_T33_reconcile import (
    Plain,
    ensure_repo,
    hand_to_worker,
    repository,
)

JOB_TIMEOUT = 300


def _email(label):
    return f"{label}-{uuid4().hex[:8]}@acme.test"


def _lines(n, prefix):
    return "".join(f"{prefix} {i + 1}\n" for i in range(n))


def _iso(at):
    return at.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


class Funnel:
    """One PR of one test: its repo, number, people, commits and the reads the assertions need."""

    def __init__(self, name, ctx):
        self.name = name
        self.ctx = ctx
        self.number = 800_000 + int(uuid4().hex[:6], 16) % 150_000
        self.tag = uuid4().hex[:6]
        self.pr_id = None
        self.step = 0

    # ---- setup ------------------------------------------------------------------------------------------------
    def start(self, ai_lines=100, human_lines=0, git_ai=True):
        """`main` with a base commit; on `feature` commit 1 holds `ai_lines` agent lines of `src/gen.py` (and, a few
        seconds later, a second commit holds `human_lines` hand-written lines of `src/human.py`). With `git_ai`
        false the commit comes from a colleague without git-ai (no note)."""
        c = self.ctx
        self.remote = c["bare_remote"](f"acme/{self.name}")
        self.heads = []
        if git_ai:
            self.alice = c["dev_user"](_email("alice"))
            self.repo = self.alice.clone(self.remote)
            self.base = self.alice.commit(
                self.repo, "base", {"README.md": f"base {self.tag}\n"}
            )
            self.alice.push(self.repo)
            hand_to_worker(self.remote.path)
            self.alice.git(
                "config", "--global", "--add", "safe.directory", "*", cwd=self.repo
            )
            repo_row = ensure_repo(
                c["github_webhook"], c["pg_query"], c["wait_for"], self.name
            )
            self.alice.git("checkout", "--quiet", "-b", "feature", cwd=self.repo)
            agent = c["fake_agent"](self.alice, self.repo)
            self.session_key = agent.session_key
            self.ai_text = _lines(ai_lines, f"ai {self.tag}")
            agent.write("src/gen.py", self.ai_text)
            self.commit1 = self.alice.commit(self.repo, "c1")
            self.heads.append(self.commit1)
            if human_lines:
                # TS20 item 3: away from the agent's tool calls, and reported as a human edit, so the lines are human
                time.sleep(3.5)
                self.alice.human_edit(
                    self.repo, "src/human.py", _lines(human_lines, f"human {self.tag}")
                )
                self.heads.append(self.alice.commit(self.repo, "c2"))
            self.push_pr()
            for sha in self.heads:
                self.alice.wait_note_server(sha)
        else:
            colleague = Plain(self.remote, _email("nogitai"))
            self.base = colleague.commit({"README.md": f"base {self.tag}\n"}, "base")
            colleague.git("push", "--quiet", "origin", "HEAD:refs/heads/main")
            hand_to_worker(self.remote.path)
            repo_row = ensure_repo(
                c["github_webhook"], c["pg_query"], c["wait_for"], self.name
            )
            colleague.git("checkout", "--quiet", "-b", "feature")
            self.heads.append(
                colleague.commit(
                    {"src/plain.py": _lines(ai_lines, f"plain {self.tag}")}, "c1"
                )
            )
            colleague.git("push", "--quiet", "origin", "feature")
            colleague.git(
                "push", "--quiet", "origin", f"feature:refs/pull/{self.number}/head"
            )
        self.repo_id = repo_row["id"]
        self.org_id = repo_row["org_id"]
        self.commits_route()
        self.post("t34_opened.json", self.heads[-1])
        self.pr_id = c["wait_for"](
            lambda: self.one(
                "SELECT id::text AS id FROM pull_requests WHERE repo_id = %s AND number = %s",
                (self.repo_id, self.number),
            ),
            timeout=60,
            message="the PR row exists",
        )["id"]
        return self

    def push_pr(self):
        self.alice.git("push", "--quiet", "origin", "feature", cwd=self.repo)
        self.alice.git(
            "push",
            "--quiet",
            "origin",
            f"feature:refs/pull/{self.number}/head",
            cwd=self.repo,
        )

    def commits_route(self):
        """What GitHub's `GET /pulls/<n>/commits` answers (pr_upsert reads it on every refresh)."""
        listed, parent = [], self.base
        for sha in self.heads:
            now = _iso(datetime.now(UTC))
            listed.append(
                {
                    "sha": sha,
                    "commit": {
                        "author": {"email": "alice@acme.example", "date": now},
                        "committer": {"email": "alice@acme.example", "date": now},
                        "message": "work",
                    },
                    "parents": [{"sha": parent}],
                }
            )
            parent = sha
        self.ctx["mock_github"].add_route(
            "GET", f"/repos/acme/{self.name}/pulls/{self.number}/commits", listed
        )

    def post(self, fixture, head, **pull_request):
        """Post a `pull_request` delivery; `updated_at` grows with every call so no event looks stale."""
        self.step += 1
        at = datetime.now(UTC) + timedelta(seconds=10 * self.step)
        repo = repository(self.name)
        patch = {
            "number": self.number,
            "repository": repo,
            "pull_request": {
                "number": self.number,
                "id": 60_000_000 + self.number,
                "node_id": f"PR_t34_{self.number}",
                "created_at": _iso(datetime.now(UTC) - timedelta(hours=1)),
                "updated_at": _iso(at),
                "head": {"sha": head, "repo": repo},
                "base": {"sha": self.base, "repo": repo},
                **pull_request,
            },
        }
        if fixture == "t34_synchronize.json":
            patch["before"] = self.heads[-2]
            patch["after"] = head
        response = self.ctx["github_webhook"](
            "pull_request", fixture, patch=patch, delivery_id=f"t34-{uuid4().hex}"
        )
        assert response.status_code == 202, response.text

    # ---- the developer keeps working ---------------------------------------------------------------------------
    def delete_lines(self, keep):
        """Commit 2: the developer deletes lines of the agent's file by hand (it keeps the first `keep`), pushes and
        GitHub announces the new head."""
        kept = "".join(self.ai_text.splitlines(keepends=True)[:keep])
        self.heads.append(self.alice.commit(self.repo, "c2", {"src/gen.py": kept}))
        self.push_pr()
        self.alice.wait_note_server(self.heads[-1])
        self.commits_route()
        self.post("t34_synchronize.json", self.heads[-1])
        return self.heads[-1]

    # ---- GitHub's merge ---------------------------------------------------------------------------------------
    def merge(self, method):
        """Merge in the platform clone, push `main`, post the push and the `closed` (merged) delivery."""
        platform = Plain(self.remote)
        platform.git("fetch", "--quiet", "origin", "feature")
        if method == "squash":
            platform.git("merge", "--quiet", "--squash", "origin/feature")
            platform.git(
                "commit", "--quiet", "-m", f"Add the generated module (#{self.number})"
            )
        else:
            platform.git(
                "merge",
                "--quiet",
                "--no-ff",
                "-m",
                f"Merge pull request #{self.number}",
                "origin/feature",
            )
        self.merge_sha = platform.git("rev-parse", "HEAD")
        platform.git("push", "--quiet", "origin", "HEAD:refs/heads/main")
        hand_to_worker(self.remote.path)
        response = self.ctx["github_webhook"](
            "push",
            "t33_main_push.json",
            patch={
                "before": self.base,
                "after": self.merge_sha,
                "repository": repository(self.name),
            },
            delivery_id=f"t34-{uuid4().hex}",
        )
        assert response.status_code == 202, response.text
        self.ctx["wait_for"](
            lambda: self.one(
                "SELECT 1 AS ok FROM pushes WHERE repo_id = %s AND after_sha = %s",
                (self.repo_id, self.merge_sha),
            ),
            timeout=60,
            message="the merge push is recorded",
        )
        at = datetime.now(UTC)
        self.post(
            "t34_closed_merged.json",
            self.heads[-1],
            merge_commit_sha=self.merge_sha,
            merged_at=_iso(at),
            closed_at=_iso(at),
        )
        return self

    def close_unmerged(self):
        at = datetime.now(UTC)
        self.post("t34_closed_unmerged.json", self.heads[-1], closed_at=_iso(at))
        return self

    def reopen(self):
        self.post("t34_reopened.json", self.heads[-1])
        return self

    # ---- reading ----------------------------------------------------------------------------------------------
    def one(self, sql, params):
        rows = self.ctx["pg_query"](sql, params)
        return rows[0] if rows else None

    def snapshots(self, head):
        """Rows of `fact_pr_snapshot` for the PR at `head`, by session (`''` is the human and untracked row)."""
        rows = self.ctx["ch_query"](
            "SELECT session_key, ai_lines, human_lines, untracked_lines FROM fact_pr_snapshot FINAL "
            "WHERE org_id = {org:UUID} AND pr_id = {pr:UUID} AND head_sha = {sha:String} ORDER BY session_key",
            {"org": self.org_id, "pr": self.pr_id, "sha": head},
        )
        return {r["session_key"]: r for r in rows}

    def wait_snapshot(self, head):
        return self.ctx["wait_for"](
            lambda: self.snapshots(head),
            timeout=JOB_TIMEOUT,
            message=f"the snapshot at {head[:8]} exists",
        )

    def final_rows(self):
        rows = self.ctx["ch_query"](
            "SELECT session_key, agent, model, outcome, merge_method, peak_ai_lines, landed_ai_lines, "
            "rejected_ai_lines, landed_human_lines FROM fact_pr_final FINAL "
            "WHERE org_id = {org:UUID} AND pr_id = {pr:UUID} ORDER BY session_key",
            {"org": self.org_id, "pr": self.pr_id},
        )
        return {r["session_key"]: r for r in rows}

    def wait_final(self):
        return self.ctx["wait_for"](
            lambda: self.final_rows() or self.failed_job(),
            timeout=JOB_TIMEOUT,
            message="fact_pr_final rows exist",
        )

    def failed_job(self):
        row = self.one(
            "SELECT last_error FROM jobs WHERE kind IN ('pr_final', 'pr_snapshot') AND status = 'failed' "
            "AND payload->>'pr_id' = %s ORDER BY updated_at DESC LIMIT 1",
            (self.pr_id,),
        )
        assert row is None, f"a T34 job failed: {row['last_error']}"

    def shares(self):
        return self.one(
            "SELECT ai_share_landed, ai_share_peak, landed_lines, landed_ai_lines FROM pull_requests WHERE id = %s",
            (self.pr_id,),
        )

    def run_again(self, kind, payload):
        """Queue the job again (a done job does not block its dedupe key) and wait until that very run is done."""
        job = self.ctx["pg_query"](
            "INSERT INTO jobs (id, org_id, kind, dedupe_key, payload, status, run_after) "
            "VALUES (gen_random_uuid(), %s, %s, %s, %s::jsonb, 'queued', now() - interval '1 day') "
            "RETURNING id::text AS id",
            (self.org_id, kind, f"{kind}-again:{uuid4().hex}", json.dumps(payload)),
        )[0]["id"]

        def done():
            row = self.one("SELECT status, last_error FROM jobs WHERE id = %s", (job,))
            assert row["status"] != "failed", row["last_error"]
            return row["status"] == "done"

        self.ctx["wait_for"](
            done, timeout=JOB_TIMEOUT, message=f"{kind} (re-run) is done"
        )

    def run_final_again(self):
        self.run_again("pr_final", {"pr_id": self.pr_id})

    def run_snapshot_again(self, head):
        self.run_again("pr_snapshot", {"pr_id": self.pr_id, "head_sha": head})


@pytest.fixture
def ctx(request):
    """The harness fixtures a Funnel needs, by name."""
    names = (
        "dev_user",
        "bare_remote",
        "fake_agent",
        "github_webhook",
        "mock_github",
        "pg_query",
        "ch_query",
        "wait_for",
    )
    return {name: request.getfixturevalue(name) for name in names}


def _scripted(ctx, name, method):
    """The task's scripted PR: 100 AI lines, the developer deletes 30 of them in commit 2, merge."""
    pr = Funnel(name, ctx).start(ai_lines=100)
    first = pr.wait_snapshot(pr.heads[0])
    assert first[pr.session_key]["ai_lines"] == 100, first
    pr.delete_lines(keep=70)
    second = pr.wait_snapshot(pr.heads[1])
    assert second[pr.session_key]["ai_lines"] == 70, second
    pr.merge(method)
    return pr


def _check_scripted(ctx, pr, method):
    final = pr.wait_final()
    row = final[pr.session_key]
    assert (row["peak_ai_lines"], row["landed_ai_lines"], row["rejected_ai_lines"]) == (
        100,
        70,
        30,
    ), final
    assert row["outcome"] == "merged" and row["merge_method"] == method, row
    assert final[""]["landed_human_lines"] == 0, final
    # M14 over the view (07 M14): 30 / 100
    m14 = ctx["ch_query"](
        "SELECT sum(rejected_ai_lines) / sum(peak_ai_lines) AS m14 FROM v_pr_review_rejection WHERE pr_id = {pr:UUID}",
        {"pr": pr.pr_id},
    )
    assert abs(m14[0]["m14"] - 0.3) < 1e-9, m14
    shares = ctx["wait_for"](
        lambda: pr.shares()["ai_share_landed"] is not None and pr.shares(), timeout=60
    )
    assert shares["ai_share_landed"] == 1.0, shares
    assert (shares["landed_lines"], shares["landed_ai_lines"]) == (70, 70), shares


def test_T34_funnel_merge_commit(stack, ctx):
    """FUN-001 to FUN-005, FUN-007 to FUN-009, MET-021: acme/alpha, merge commit. Snapshots at both heads (100 then
    70 AI lines), then peak 100, landed 70, rejected 30, M14 = 0.30 and `ai_share_landed = 1.0`. The same jobs run
    again change nothing (FUN-003, FUN-008 AC1)."""
    pr = _scripted(ctx, "alpha", "merge")
    _check_scripted(ctx, pr, "merge")
    before = (
        pr.final_rows(),
        pr.snapshots(pr.heads[0]),
        pr.snapshots(pr.heads[1]),
        pr.shares(),
    )
    pr.run_final_again()
    pr.run_snapshot_again(pr.heads[1])
    assert (
        pr.final_rows(),
        pr.snapshots(pr.heads[0]),
        pr.snapshots(pr.heads[1]),
        pr.shares(),
    ) == before


def test_T34_funnel_squash(stack, ctx):
    """FUN-005: acme/beta, squash merge: the same numbers, landed 70 through the squash commit's reconciled note."""
    pr = _scripted(ctx, "beta", "squash")
    _check_scripted(ctx, pr, "squash")


def test_T34_closed_unmerged(stack, ctx):
    """FUN-006, FUN-009 AC3: 50 AI lines, closed without merging: peak 50, landed 0, rejected 50, outcome closed,
    `ai_share_landed` NULL."""
    pr = Funnel("alpha", ctx).start(ai_lines=50)
    pr.wait_snapshot(pr.heads[0])
    pr.close_unmerged()
    final = pr.wait_final()
    row = final[pr.session_key]
    assert (row["peak_ai_lines"], row["landed_ai_lines"], row["rejected_ai_lines"]) == (
        50,
        0,
        50,
    ), final
    assert row["outcome"] == "closed", row
    assert row["merge_method"] == "", row
    shares = pr.shares()
    assert shares["ai_share_landed"] is None, shares


def test_T34_idempotent(stack, ctx):
    """FUN-003, FUN-008 AC1: `pr_snapshot` and `pr_final` queued again for a closed PR add no row and change no value
    (counted with FINAL); the merged path is repeated in test_T34_funnel_merge_commit."""
    pr = Funnel("alpha", ctx).start(ai_lines=30)
    pr.wait_snapshot(pr.heads[0])
    pr.close_unmerged()
    pr.wait_final()
    wait_for = ctx["wait_for"]
    wait_for(
        lambda: pr.shares()["landed_lines"] is not None,
        timeout=60,
        message="the PR columns are set",
    )
    count = "SELECT count() AS n FROM {table} FINAL WHERE org_id = {{org:UUID}} AND pr_id = {{pr:UUID}}"
    ids = {"org": pr.org_id, "pr": pr.pr_id}
    before = (
        pr.final_rows(),
        pr.snapshots(pr.heads[0]),
        pr.shares(),
        ctx["ch_query"](count.format(table="fact_pr_final"), ids),
        ctx["ch_query"](count.format(table="fact_pr_snapshot"), ids),
    )
    pr.run_final_again()
    pr.run_snapshot_again(pr.heads[0])
    after = (
        pr.final_rows(),
        pr.snapshots(pr.heads[0]),
        pr.shares(),
        ctx["ch_query"](count.format(table="fact_pr_final"), ids),
        ctx["ch_query"](count.format(table="fact_pr_snapshot"), ids),
    )
    assert after == before


def test_T34_reopen_clears_final(stack, ctx):
    """FUN-008 AC2 (G29): a closed PR is reopened: no `fact_pr_final` rows, the four PR columns NULL, a second reopen
    changes nothing; the next close recomputes the rows."""
    wait_for = ctx["wait_for"]
    pr = Funnel("alpha", ctx).start(ai_lines=50)
    pr.wait_snapshot(pr.heads[0])
    pr.close_unmerged()
    pr.wait_final()
    wait_for(
        lambda: pr.shares()["landed_lines"] is not None,
        timeout=60,
        message="the PR columns are set",
    )

    pr.reopen()
    wait_for(
        lambda: not pr.final_rows(),
        timeout=JOB_TIMEOUT,
        message="the final rows are deleted",
    )
    wait_for(
        lambda: all(v is None for v in pr.shares().values()),
        timeout=60,
        message="the four PR columns are NULL",
    )
    pr.reopen()  # the second reopen: nothing to delete, nothing to clear
    pr.run_final_again()
    assert pr.final_rows() == {}
    assert all(v is None for v in pr.shares().values())

    pr.close_unmerged()
    final = wait_for(
        lambda: pr.final_rows() or pr.failed_job(),
        timeout=JOB_TIMEOUT,
        message="the rows are recomputed",
    )
    assert final[pr.session_key]["peak_ai_lines"] == 50, final


def test_T34_mixed_human(stack, ctx):
    """FUN-002 AC1, FUN-009 AC1: the agent writes 20 lines, the developer 5 more in another file: the snapshot has
    S1 = 20 and a `''` row with human_lines = 5; after the merge `ai_share_landed = 20 / 25 = 0.8`."""
    wait_for = ctx["wait_for"]
    pr = Funnel("alpha", ctx).start(ai_lines=20, human_lines=5)
    snap = pr.wait_snapshot(pr.heads[-1])
    assert snap[pr.session_key]["ai_lines"] == 20, snap
    assert snap[""]["human_lines"] == 5 and snap[""]["untracked_lines"] == 0, snap
    pr.merge("merge")
    final = pr.wait_final()
    assert final[pr.session_key]["landed_ai_lines"] == 20, final
    assert final[""]["landed_human_lines"] == 5, final
    shares = wait_for(
        lambda: pr.shares()["ai_share_landed"] is not None and pr.shares(), timeout=60
    )
    assert abs(shares["ai_share_landed"] - 0.8) < 1e-6, shares
    assert (shares["landed_lines"], shares["landed_ai_lines"]) == (25, 20), shares


def test_T34_untracked_lines(stack, ctx):
    """FUN-002 AC2: a PR whose only commit came from a colleague without git-ai (10 lines, no note): the `''` row has
    untracked_lines = 10 (never human, D10) and no AI session row."""
    pr = Funnel("alpha", ctx).start(ai_lines=10, git_ai=False)
    snap = pr.wait_snapshot(pr.heads[-1])
    assert set(snap) == {""}, snap
    assert snap[""]["untracked_lines"] == 10 and snap[""]["human_lines"] == 0, snap


def test_T34_final_without_snapshots(stack, ctx):
    """Step 4.2: a PR the stack never snapshotted (merged before it existed) is snapshotted at its last head when
    `pr_final` runs. The head is already part of `main` then, so the base is the PR's recorded `base_sha`: peak 40,
    landed 40, rejected 0."""
    pr = Funnel("alpha", ctx).start(ai_lines=40)
    pr.wait_snapshot(pr.heads[0])
    pr.merge("merge")
    pr.wait_final()
    ids = {"org": pr.org_id, "pr": pr.pr_id}
    for table in ("fact_pr_snapshot", "fact_pr_final"):
        ctx["ch_query"](
            f"ALTER TABLE {table} DELETE WHERE org_id = {{org:UUID}} AND pr_id = {{pr:UUID}} "
            "SETTINGS mutations_sync = 2",
            ids,
        )
    assert pr.snapshots(pr.heads[0]) == {} and pr.final_rows() == {}
    pr.run_final_again()
    final = pr.final_rows()
    row = final[pr.session_key]
    assert (row["peak_ai_lines"], row["landed_ai_lines"], row["rejected_ai_lines"]) == (
        40,
        40,
        0,
    ), final
    assert pr.snapshots(pr.heads[0])[pr.session_key]["ai_lines"] == 40

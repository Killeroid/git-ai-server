"""I4 e2e: attribution survives every GitHub merge strategy, late notes are reconciled, the funnel numbers are exact.

Verifies REC-001, REC-003 to REC-007, REC-009 to REC-012, REC-014 to REC-018, REC-020, REC-021, FUN-001, FUN-002,
FUN-004 to FUN-008, FUN-010, MET-018, MET-021, ATT-031 (the benchmark is a separate run, see the report), NFR-004,
CMP-012. Each test builds its own history (own PR number, own people, own bare remote) and reads only its own SHAs,
because `acme/alpha`, `acme/beta` and `acme/gamma` are shared with other tests. GitHub's merge is simulated with plain
git in a "platform" clone and announced with the `push` and `pull_request` fixtures (as in T33 and T34); the worker
runs the stock pinned `git-ai ci local merge` and `sync` in its sandbox.

The card's history (every strategy): alice's PR has 2 commits. Commit 1: the agent writes 40 lines of `src/app.py` and
alice hand-writes 10 lines of `src/util.py`. Commit 2: 5 of the AI lines are removed and 5 human lines are added
(`src/extra.py`). After a merge 35 AI lines remain in `main`.

Two numbers of the card are read at their contract level, see docs/integration/I4-report.md, defect 1:
`fact_landed_attribution` holds the lines each landed commit ADDED (09 section 10 D3, 07 M01, ATT-020), so a merge
commit or a rebase, which land commit 1 (40 AI lines) and commit 2 (no AI lines) separately, sum to 40 AI lines there,
while a squash (one net diff) and the PR-level `fact_pr_final.landed_ai_lines` (a blame of the net diff) give 35.
"""

import json
import time
from datetime import UTC, datetime, timedelta
from uuid import uuid4

import pytest
from test_T33_reconcile import (
    Plain,
    Pr,
    ai_lines,
    blame_on_main,
    ensure_repo,
    hand_to_worker,
    sign_in,
    sign_out,
)
from test_T34_funnel import Funnel
from test_T34_funnel import _check_scripted as check_scripted_funnel

JOB_TIMEOUT = 300


def _email(label):
    return f"{label}-{uuid4().hex[:8]}@acme.test"


def _lines(n, prefix):
    return "".join(f"{prefix} {i + 1}\n" for i in range(n))


@pytest.fixture(autouse=True)
def _restore_server_clock(stack, clock):
    """Tests here move the server clock 25 hours ahead, past the web session lifetime. After each one that did, reset
    the clock and drop the harness's cached admin session (`stack.admin`), so later tests of other files sign in again
    (docs/handoffs/MRG2.md)."""
    yield
    if abs((clock.now() - datetime.now(UTC)).total_seconds()) > 60:
        clock.reset()
        stack._admin = None


@pytest.fixture
def ctx(request):
    """The harness fixtures the PR builders need, by name."""
    names = (
        "stack",
        "dev_user",
        "bare_remote",
        "fake_agent",
        "github_webhook",
        "mock_github",
        "pg_query",
        "ch_query",
        "wait_for",
        "clock",
    )
    return {name: request.getfixturevalue(name) for name in names}


def _only_session(blame, session_key):
    """True when `git-ai blame --json` has AI lines and every one belongs to `session_key` (`<session>::<prompt>`)."""
    owners = list(blame["lines"].values())
    return bool(owners) and all(o.startswith(session_key) for o in owners)


def _no_ai(dev, repo, path, lines):
    """`path` has no AI line in `git-ai blame`, and blame did answer for all `lines` of it (not an empty result)."""
    count, _ = ai_lines(dev, repo, path)
    text = dev.git_ai("blame", path, cwd=repo).stdout
    assert len(text.splitlines()) == lines, text
    assert count == 0


class Card(Pr):
    """The card's PR: commit 1 = 40 AI lines + 10 human lines, commit 2 = 5 AI lines removed + 5 human lines added.
    `churn` builds the MET-018 history instead: the agent rewrites one file 5 times, then commits 20 lines."""

    def start(self, hold_c2=False, churn=False):
        c = self.ctx
        self.remote = c["bare_remote"](f"acme/{self.name}")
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
        if churn:
            for version in range(5):
                agent.write("src/app.py", _lines(20, f"ai {self.tag} v{version}"))
            self.c1 = self.c2 = self.alice.commit(self.repo, "c1")
            self.heads = [self.c1]
        else:
            ai_text = _lines(40, f"ai {self.tag}")
            agent.write("src/app.py", ai_text)
            # The git-ai client drops a known_human checkpoint within 1 s of an AI checkpoint (09 TS20 item 3): a
            # client-side debounce on its own wall clock, not a wait for the server.
            time.sleep(3.5)
            self.alice.human_edit(
                self.repo, "src/util.py", _lines(10, f"human {self.tag}")
            )
            self.c1 = self.alice.commit(self.repo, "c1")
            self.alice.wait_note_server(self.c1)
            if hold_c2:
                sign_out(
                    self.alice
                )  # the CLI keeps commit 2's note and does not upload it
            kept = "".join(ai_text.splitlines(keepends=True)[:35])
            (self.repo / "src" / "app.py").write_text(kept)
            self.alice.human_edit(
                self.repo, "src/extra.py", _lines(5, f"extra {self.tag}")
            )
            self.c2 = self.alice.commit(self.repo, "c2")
            self.heads = [self.c1, self.c2]
        self.alice.git("push", "--quiet", "origin", "feature", cwd=self.repo)
        self.alice.git(
            "push",
            "--quiet",
            "origin",
            f"feature:refs/pull/{self.number}/head",
            cwd=self.repo,
        )
        for sha in self.heads:
            if not (hold_c2 and sha == self.c2):
                self.alice.wait_note_server(sha)
        self.repo_id = repo_row["id"]
        self.org_id = repo_row["org_id"]
        self.commits_route(self.heads, self.base)
        self.post_pr("t33_opened.json", self.c2)
        self.pr_id = c["wait_for"](
            lambda: self.one(
                "SELECT id::text AS id FROM pull_requests WHERE repo_id = %s AND number = %s",
                (self.repo_id, self.number),
            ),
            timeout=60,
            message="the PR row exists",
        )["id"]
        return self

    # ---- reads ------------------------------------------------------------------------------------------------
    def fact_rows(self, shas):
        """`(commit_class, origin_kind, lines)` summed over `shas` in `fact_landed_attribution` (FINAL), sorted."""
        literal = "[" + ",".join(f"'{sha}'" for sha in shas) + "]"
        rows = self.ctx["ch_query"](
            "SELECT commit_class, origin_kind, sum(lines) AS lines FROM fact_landed_attribution FINAL "
            "WHERE repo_id = {repo:UUID} AND has({shas:Array(String)}, commit_sha) "
            "GROUP BY commit_class, origin_kind ORDER BY commit_class, origin_kind",
            {"repo": self.repo_id, "shas": literal},
        )
        return [(r["commit_class"], r["origin_kind"], int(r["lines"])) for r in rows]

    def wait_facts(self, shas, ai, total):
        """Wait until the commits' facts hold exactly `ai` AI lines and `total` lines (never an empty set)."""

        def settled():
            rows = self.fact_rows(shas)
            got_ai = sum(n for _, kind, n in rows if kind == "ai")
            got_total = sum(n for _, _, n in rows)
            return rows if rows and (got_ai, got_total) == (ai, total) else None

        return self.ctx["wait_for"](
            settled,
            timeout=JOB_TIMEOUT,
            message=f"the facts of {len(shas)} commit(s) are ai={ai} total={total}",
        )

    def wait_tracked(self, sha, source=None):
        def tracked():
            row = self.commit_row(sha)
            ok = row and row["tracking"] == "tracked"
            return ok and (source is None or row["tracking_source"] == source)

        self.ctx["wait_for"](
            tracked, timeout=120, message=f"{sha[:8]} is tracked ({source})"
        )

    def final_rows(self):
        rows = self.ctx["ch_query"](
            "SELECT session_key, outcome, merge_method, peak_ai_lines, landed_ai_lines, rejected_ai_lines, "
            "landed_human_lines FROM fact_pr_final FINAL WHERE org_id = {org:UUID} AND pr_id = {pr:UUID}",
            {"org": self.org_id, "pr": self.pr_id},
        )
        return {r["session_key"]: r for r in rows}

    def wait_final(self):
        return self.ctx["wait_for"](
            lambda: self.final_rows().get(self.session_key),
            timeout=JOB_TIMEOUT,
            message="fact_pr_final has the session's row",
        )

    def snapshot(self, head):
        rows = self.ctx["ch_query"](
            "SELECT session_key, ai_lines FROM fact_pr_snapshot FINAL "
            "WHERE org_id = {org:UUID} AND pr_id = {pr:UUID} AND head_sha = {sha:String}",
            {"org": self.org_id, "pr": self.pr_id, "sha": head},
        )
        return {r["session_key"]: int(r["ai_lines"]) for r in rows}

    def snapshot_other(self, head):
        """The `''` row (human and untracked lines) of the snapshot at `head`."""
        rows = self.ctx["ch_query"](
            "SELECT human_lines, untracked_lines FROM fact_pr_snapshot FINAL WHERE org_id = {org:UUID} "
            "AND pr_id = {pr:UUID} AND head_sha = {sha:String} AND session_key = ''",
            {"org": self.org_id, "pr": self.pr_id, "sha": head},
        )
        assert len(rows) == 1, rows
        return {k: int(v) for k, v in rows[0].items()}

    def quiet(self, shas):
        """True when no job of this PR or of these commits is queued or running."""
        return (
            self.one(
                "SELECT count(*) AS n FROM jobs WHERE status IN ('queued', 'running') AND "
                "(payload->>'pr_id' = %s OR (payload->>'repo_id' = %s AND payload->>'commit_sha' = ANY(%s)))",
                (self.pr_id, self.repo_id, list(shas)),
            )["n"]
            == 0
        )

    def server_note(self, sha):
        row = self.one(
            "SELECT content FROM notes WHERE commit_sha = %s ORDER BY updated_at DESC LIMIT 1",
            (sha,),
        )
        return row and row["content"]


def _reconciled_squash(ctx, name="beta", hold_c2=False):
    pr = Card(name, ctx).start(hold_c2=hold_c2)
    pr.merge("squash")
    return pr


def _check_squash(ctx, pr):
    """The squash result every squash-shaped test shares: server note, tracked, AI 35, blame like the PR head."""
    squash = pr.merge_sha
    assert pr.created == [squash]
    assert pr.pr_row()["merge_method"] == "squash"
    assert pr.landed() == [squash]
    assert pr.latest_source(squash) == "server_reconcile"
    pr.wait_tracked(squash, "server")
    rows = pr.wait_facts([squash], ai=35, total=50)
    assert all(cls == "tracked" for cls, _, _ in rows), rows
    final = pr.wait_final()
    assert (final["landed_ai_lines"], final["outcome"], final["merge_method"]) == (
        35,
        "merged",
        "squash",
    ), final
    # blame on main (a fresh clone, notes from the server) equals blame at the PR head
    head_count, head_out = ai_lines(pr.alice, pr.repo, "src/app.py")
    bob, repo = blame_on_main(ctx, pr.remote)
    main_count, main_out = ai_lines(bob, repo, "src/app.py")
    assert head_count == main_count == 35, (head_out, main_out)
    assert _only_session(main_out, pr.session_key), main_out
    _no_ai(bob, repo, "src/util.py", 10)


def test_I4_merge_commit(ctx):
    """REC-012 (no CLI run for a merge commit), REC-016 (blame on main shows the PR's attribution), ATT-003 (the
    PR's commits landed), FUN-005 (landed AI 35): a merge commit on acme/alpha. The merge commit has `tracking =
    merge` and no fact rows; the PR's two commits landed; the facts of the two commits hold 40 AI lines (lines each
    commit added) and the PR level and blame hold 35: OPEN OWNER DECISION, report defect 1."""
    pr = Card("alpha", ctx).start()
    pr.merge("merge")
    pr.wait_job()
    assert pr.pr_row()["merge_method"] == "merge"
    assert pr.landed() == sorted([pr.c1, pr.c2])
    ctx["wait_for"](
        lambda: (
            pr.commit_row(pr.merge_sha)
            and pr.commit_row(pr.merge_sha)["tracking"] == "merge"
        ),
        timeout=120,
        message="the merge commit has tracking = merge",
    )
    assert pr.latest_source(pr.merge_sha) is None  # the CLI did not run
    # the commits' own facts: lines each commit added (D3), see the module docstring (report defect 1)
    rows = pr.wait_facts([pr.c1, pr.c2], ai=40, total=55)
    assert rows == [("tracked", "ai", 40), ("tracked", "human", 15)], rows
    final = pr.wait_final()
    assert (final["landed_ai_lines"], final["merge_method"]) == (35, "merge"), final
    # absence is only meaningful once every job of the PR and its commits has finished (no timing-vacuous pass)
    ctx["wait_for"](
        lambda: pr.quiet([pr.c1, pr.c2, pr.merge_sha]),
        timeout=JOB_TIMEOUT,
        message="no job is left for the merge commit",
    )
    assert pr.fact_rows([pr.c1, pr.c2]) != []
    assert pr.fact_rows([pr.merge_sha]) == []
    bob, repo = blame_on_main(ctx, pr.remote)
    count, out = ai_lines(bob, repo, "src/app.py")
    assert count == 35, out
    assert _only_session(out, pr.session_key), out
    _no_ai(bob, repo, "src/util.py", 10)


def test_I4_squash(ctx):
    """REC-001 (squash reconciled), REC-007 (the note comes from the pinned CLI, never re-implemented), REC-010
    (`server_reconcile` version, `created_by_platform`, `tracking_source = server`), REC-014 (one note on the squash
    commit with the AI lines at the PR head), REC-016 (blame on main equals the PR head), REC-017 (`pr_final` ran,
    the squash commit's facts exist): a squash on acme/beta, class `tracked`, 35 AI lines, `merge_method` squash."""
    pr = _reconciled_squash(ctx)
    pr.wait_job()
    _check_squash(ctx, pr)


def test_I4_rebase(ctx):
    """REC-015 (rebase merge: each rebased commit has a server note), REC-007 (written by the pinned CLI), REC-016
    (blame on main), REC-017 (`pr_final` ran, facts of the new commits exist): a rebase merge on acme/gamma; 35 AI
    lines remain (40 in the per-commit facts, OPEN OWNER DECISION, report defect 1)."""
    pr = Card("gamma", ctx).start()
    pr.merge("rebase")
    pr.wait_job()
    assert len(pr.created) == 2
    assert pr.pr_row()["merge_method"] == "rebase"
    assert pr.landed() == sorted(pr.created)
    for sha in pr.created:
        assert pr.latest_source(sha) == "server_reconcile", sha
        assert pr.commit_row(sha)["created_by_platform"] is True
    rows = pr.wait_facts(pr.created, ai=40, total=55)
    assert rows == [("tracked", "ai", 40), ("tracked", "human", 15)], rows
    final = pr.wait_final()
    assert (final["landed_ai_lines"], final["merge_method"]) == (35, "rebase"), final
    bob, repo = blame_on_main(ctx, pr.remote)
    count, out = ai_lines(bob, repo, "src/app.py")
    assert count == 35, out
    assert _only_session(out, pr.session_key), out
    _no_ai(bob, repo, "src/util.py", 10)


def test_I4_late_note(ctx):
    """REC-003 (park on the missing note), REC-004 (wake when it arrives), REC-009 (done only with the server holding
    the note): the squash merge happens before commit 2's note uploads (alice's CLI is signed
    out). `reconcile_merge` parks on `note:<commit 2>`; after the note uploads it wakes and the result equals the
    squash test's."""
    pr = _reconciled_squash(ctx, hold_c2=True)
    parked = pr.wait_job("parked")
    assert parked["waiting_on"] == f"note:{pr.c2}"
    assert pr.latest_source(pr.merge_sha) is None
    sign_in(pr.alice, ctx["stack"])
    pr.alice.wait_note_server(pr.c2, timeout=60)
    pr.wait_job()
    assert pr.job()["waiting_on"] is None
    _check_squash(ctx, pr)


def test_I4_untracked_pr(ctx):
    """REC-005 (after the deadline the parked job is re-queued with `deadline_passed` and completes), REC-006 (all
    sources untracked: no CLI run, result `untracked`), D10: a PR whose commits never get notes; no lines in a
    `human` row."""
    clock = ctx["clock"]
    pr = Pr("beta", ctx).start(with_gitai=False)
    pr.merge("squash")
    pr.wait_job("parked")  # the commits are pending until the grace period ends
    clock.advance(timedelta(hours=25))
    pr.sweep()
    done = pr.wait_job()
    assert done["deadline_passed"] is True
    assert pr.latest_source(pr.merge_sha) is None
    ctx["wait_for"](
        lambda: pr.commit_row(pr.merge_sha)["tracking"] == "untracked",
        timeout=120,
        message="the squash commit is untracked",
    )
    rows = ctx["wait_for"](
        lambda: Card.fact_rows(pr, [pr.merge_sha]),
        timeout=JOB_TIMEOUT,
        message="the untracked commit has fact rows",
    )
    assert rows == [("untracked", "untracked", 50)], rows


def test_I4_platform_precedence(ctx):
    """REC-011, D9: after the squash is reconciled, a conflicting client note for the squash SHA is uploaded with
    alice's own token. The current note stays the server's version."""
    stack = ctx["stack"]
    pr = _reconciled_squash(ctx)
    pr.wait_job()
    squash = pr.merge_sha
    assert pr.latest_source(squash) == "server_reconcile"
    token = json.loads(
        (pr.alice.home / ".git-ai" / "internal" / "credentials").read_text()
    )["access_token"]

    def current():
        """The note `GET /worker/notes/` serves for the squash commit (D9 precedence applied)."""
        read = stack.client.get(
            f"{stack.base_url}/worker/notes/?commits={squash}",
            headers={"Authorization": f"Bearer {token}"},
        )
        assert read.status_code == 200, read.text
        return read.json()["notes"].get(squash)

    server_note = current()
    assert server_note and pr.session_key in server_note
    conflicting = pr.server_note(
        pr.c1
    )  # alice's own commit-1 note: a different, valid note
    assert conflicting and conflicting != server_note
    versions_before = pr.versions(squash)
    response = stack.client.post(
        f"{stack.base_url}/worker/notes/upload",
        headers={"Authorization": f"Bearer {token}"},
        json={"entries": [{"commit_sha": squash, "content": conflicting}]},
    )
    assert response.status_code == 200, response.text
    assert response.json()["success_count"] == 1, response.text
    # the upload is accepted and stored as a client version, but the platform's version stays current
    assert pr.versions(squash) == versions_before + 1
    assert (
        pr.one(
            "SELECT count(*) AS n FROM note_versions WHERE commit_sha = %s AND source = 'client'",
            (squash,),
        )["n"]
        == 1
    )
    assert current() == server_note
    pr.wait_tracked(squash, "server")


def test_I4_reconcile_idempotent(ctx):
    """REC-020: `reconcile_merge` for the squash PR run a second time adds no `note_versions` row and leaves the
    PR columns, the landed commits and the facts as they were."""
    pr = _reconciled_squash(ctx)
    first = pr.wait_job()
    squash = pr.merge_sha
    pr.wait_facts([squash], ai=35, total=50)
    ctx["wait_for"](
        lambda: pr.quiet([squash]), timeout=JOB_TIMEOUT, message="no job is left"
    )

    def state():
        return (
            pr.pr_row()["merge_method"],
            pr.landed(),
            pr.versions(squash),
            pr.fact_rows([squash]),
            pr.final_rows(),
        )

    before = state()
    assert before[2] >= 1
    pr.ctx["pg_query"](
        "INSERT INTO jobs (id, org_id, kind, dedupe_key, payload, status, run_after) "
        "VALUES (gen_random_uuid(), %s, 'reconcile_merge', %s, %s::jsonb, 'queued', now() - interval '1 day')",
        (pr.org_id, f"rmerge:{pr.pr_id}", json.dumps({"pr_id": pr.pr_id})),
    )
    ctx["wait_for"](
        lambda: (
            (row := pr.job()) and row["id"] != first["id"] and row["status"] == "done"
        ),
        timeout=JOB_TIMEOUT,
        message="the second run finished",
    )
    ctx["wait_for"](
        lambda: pr.quiet([squash]), timeout=JOB_TIMEOUT, message="no job is left"
    )
    assert state() == before


def test_I4_funnel_scripted(ctx):
    """FUN-001 (snapshots at both heads), FUN-004 (peak = max of the snapshots), FUN-005 (landed from the reconciled
    squash), FUN-007 (rejected = peak - landed), FUN-008 (the stored row: outcome, merge method, the three counts),
    MET-021 (M14 = 0.3 from the view): the agent writes 100 lines in the PR, the developer
    deletes 30 in a later commit, squash merge on acme/gamma: `fact_pr_final` peak 100, landed 70, rejected 30
    (07 M14 = 0.3); T34's own checker also proves the PR share columns."""
    pr = Funnel("gamma", ctx).start(ai_lines=100)
    first = pr.wait_snapshot(pr.heads[0])
    assert first[pr.session_key]["ai_lines"] == 100, first
    pr.delete_lines(keep=70)
    second = pr.wait_snapshot(pr.heads[1])
    assert second[pr.session_key]["ai_lines"] == 70, second
    pr.merge("squash")
    check_scripted_funnel(ctx, pr, "squash")


def test_I4_closed_unmerged(ctx):
    """FUN-006 (closed unmerged lands 0), FUN-007 (rejected = peak), FUN-008 (outcome `closed`): a PR with 50 AI
    lines closed without merging: landed 0, rejected 50."""
    pr = Funnel("gamma", ctx).start(ai_lines=50)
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


def test_I4_stage1_is_churn(ctx):
    """MET-018 (M11 = 100 from 5 checkpoints), FUN-010 (data side: stage 1 is churn, M14 unaffected; the label text
    is I5), D39: the agent rewrites one file 5 times before committing 20 lines. M11 (gross output, the sum of
    the session's `ai_agent` checkpoint lines) is at least 5 times M02 (the 20 landed AI lines of that session); M14
    is unaffected (peak 20, landed 20, rejected 0)."""
    pr = Card("alpha", ctx).start(churn=True)
    pr.merge("merge")
    pr.wait_job()
    pr.wait_facts([pr.c1], ai=20, total=20)

    def m11():
        rows = ctx["ch_query"](
            "SELECT sum(lines_added) AS n, count() AS c FROM fact_checkpoint FINAL "
            "WHERE session_id = {s:String} AND kind = 'ai_agent'",
            {"s": pr.session_key},
        )
        return int(rows[0]["n"]) if int(rows[0]["c"]) >= 5 else None

    gross = ctx["wait_for"](
        m11, timeout=120, message="five ai_agent checkpoints of the session"
    )
    m02 = sum(n for _, kind, n in pr.fact_rows([pr.c1]) if kind == "ai")
    assert m02 == 20
    assert gross >= 5 * m02, (gross, m02)
    final = pr.wait_final()
    assert (
        final["peak_ai_lines"],
        final["landed_ai_lines"],
        final["rejected_ai_lines"],
    ) == (20, 20, 0), final


def test_I4_synchronize(ctx):
    """REC-018 (`reconcile_sync` after a force-push gives the rewritten commits server notes), FUN-001 (a new
    `pr_snapshot` for the new head), FUN-002 (the `''` row of the snapshots), FUN-007 (peak, landed, rejected after
    the merge): a rebased PR branch is force-pushed; the AI lines are unchanged and so is the peak."""
    pr = Card("beta", ctx).start()
    old = ctx["wait_for"](
        lambda: pr.snapshot(pr.c2),
        timeout=JOB_TIMEOUT,
        message="the snapshot of the first head",
    )
    assert old[pr.session_key] == 35, old
    platform = Plain(pr.remote)
    platform.commit({"NOTICE": f"main moves {pr.tag}\n"}, "main moves")
    platform.git("push", "--quiet", "origin", "HEAD:refs/heads/main")
    platform.git("checkout", "--quiet", "-B", "feature", "origin/feature")
    platform.git("rebase", "--quiet", "main")
    head = platform.git("rev-parse", "HEAD")
    rewritten = platform.git("rev-list", "--reverse", head, "^main").split()
    assert len(rewritten) == 2
    platform.git(
        "push",
        "--quiet",
        "--force",
        "origin",
        "feature",
        f"feature:refs/pull/{pr.number}/head",
    )
    hand_to_worker(pr.remote.path)
    pr.commits_route(rewritten, platform.git("rev-parse", "main"))
    pr.head_before = pr.c2
    pr.post_pr("t33_synchronize.json", head)
    pr.wait_job(kind="reconcile_sync", key=f"rsync:{pr.pr_id}:{head}")
    for sha in rewritten:
        assert pr.latest_source(sha) == "server_reconcile", sha
    assert pr.job("pr_snapshot", f"snap:{pr.pr_id}:{head}") is not None
    new = ctx["wait_for"](
        lambda: pr.snapshot(head),
        timeout=JOB_TIMEOUT,
        message="the snapshot of the new head",
    )
    assert new[pr.session_key] == old[pr.session_key] == 35, (old, new)
    assert pr.snapshot(pr.c2) == old
    # FUN-002: the `''` row of each snapshot holds the not-AI lines (10 + 5 hand-written) and no untracked lines
    for at in (pr.c2, head):
        other = pr.snapshot_other(at)
        assert (other["human_lines"], other["untracked_lines"]) == (15, 0), (at, other)
    # "peak unchanged": the peak is only stored by `pr_final`, so the PR is squash-merged after the force-push (main
    # is the rebase target) and the final row must show the same 35 as peak, landed and no rejection
    pr.base = platform.git("rev-parse", "main")
    pr.c2 = head
    pr.merge("squash")
    final = pr.wait_final()
    assert (
        final["peak_ai_lines"],
        final["landed_ai_lines"],
        final["rejected_ai_lines"],
    ) == (35, 35, 0), final

"""T41 end-to-end tests: retention enforcement and person erasure through the real api and worker.

Requirement IDs: GH-030, TRN-007, RET-002, RET-003, RET-004, RET-005, RET-006, RET-007, RET-008, RET-009, RET-012,
PRV-018 (the erasure runs are audited), ADM-016 (the page is covered by web/tests/erasure).

The data to remove is seeded with SQL (Postgres as the schema owner, ClickHouse as the admin login): the client
flows that produce it are covered by the tasks that own them. Retention runs are started by queueing the job for a
throw-away org, so no test depends on the daily schedule.
"""

import json
import uuid

import pytest


def unique_email(prefix="bob"):
    return f"{prefix}-{uuid.uuid4().hex[:8]}@acme.test"


def default_org(pg_query):
    row = pg_query("SELECT id, slug FROM orgs WHERE is_default")[0]
    return {"id": str(row["id"]), "slug": row["slug"]}


def person_id(pg_query, email):
    return str(
        pg_query(
            "SELECT id FROM people WHERE lower(primary_email) = lower(%s)", [email]
        )[0]["id"]
    )


def post_request(admin, person, mode, scope=None, headers=None):
    body = {"person_id": person, "mode": mode}
    if scope is not None:
        body["scope"] = scope
    return admin.post("/v1/admin/erasure", json=body, headers=headers)


def wait_status(admin, request_id, wait_for, status="done", headers=None, timeout=120):
    def check():
        body = admin.get(f"/v1/admin/erasure/{request_id}", headers=headers).json()
        return body if body["status"] == status else None

    return wait_for(
        check, timeout=timeout, message=f"request {request_id} is not {status}"
    )


def run_job(pg_query, wait_for, kind, org_id, payload=None):
    job = pg_query(
        "INSERT INTO jobs (id, org_id, kind, payload, status) "
        "VALUES (gen_random_uuid(), %s, %s, %s::jsonb, 'queued') RETURNING id",
        [org_id, kind, json.dumps(payload or {})],
    )[0]["id"]

    def finished():
        row = pg_query("SELECT status FROM jobs WHERE id = %s", [job])[0]
        return row["status"] in ("done", "failed") and row["status"]

    assert wait_for(finished, timeout=120, message=f"{kind} did not finish") == "done"


def ch_events(ch_query, org_id, session, person=None, age="2 DAY"):
    ch_query(
        "INSERT INTO fact_session_events (org_id, event_ts, received_at, person_id, session_id, tool, event_key, raw_json) "
        f"SELECT {{org:UUID}}, now64(3) - INTERVAL {age}, now64(3), {{p:Nullable(UUID)}}, {{s:String}}, 'claude', "
        "concat('e', toString(number)), '{\"t\":\"secret\"}' FROM numbers(2)",
        {"org": org_id, "p": person or "\\N", "s": session},
    )


def session_events(ch_query, org_id, session):
    return int(
        ch_query(
            "SELECT count() AS n FROM fact_session_events FINAL WHERE org_id = {org:UUID} AND session_id = {s:String}",
            {"org": org_id, "s": session},
        )[0]["n"]
    )


def seed_person_data(pg_query, ch_query, org_id, person, email, tag):
    """A session with transcripts, a checkpoint, a Claude Code cost row, a raw OTel row and a note, all of `person`."""
    session = f"t41-{tag}-{uuid.uuid4().hex[:8]}"
    ch_events(ch_query, org_id, session, person)
    ch_query(
        "INSERT INTO fact_checkpoint (org_id, event_ts, received_at, checkpoint_ts, person_id, author, session_id, file_path, tool) "
        "SELECT {org:UUID}, now64(3), now64(3), now64(3), {p:UUID}, concat('Bob <', {e:String}, '>'), {s:String}, 'a.py', 'claude'",
        {"org": org_id, "p": person, "e": email, "s": session},
    )
    ch_query(
        "INSERT INTO fact_cc_cost (org_id, ts, email, session_id, tool, cost_usd) "
        "SELECT {org:UUID}, now64(3), {e:String}, {s:String}, 'claude', 1.5",
        {"org": org_id, "e": email, "s": session},
    )
    ch_query(
        "INSERT INTO otel_metrics_sum (ServiceName, MetricName, TimeUnix, Value, ResourceAttributes) "
        "SELECT 'claude-code', 'm', now64(9), 1, map('gitai.org_id', toString({org:UUID}), 'user.email', {e:String})",
        {"org": org_id, "e": email},
    )
    sha = uuid.uuid4().hex + uuid.uuid4().hex[:8]
    pg_query(
        "INSERT INTO notes (org_id, commit_sha, current_version, content, content_sha256, parse_status) "
        "VALUES (%s, %s, 1, %s, 'x', 'ok')",
        [org_id, sha, f'{{"note":"{email}"}}'],
    )
    pg_query(
        "INSERT INTO note_versions (org_id, commit_sha, version, content, content_sha256, principal_type, source) "
        "VALUES (%s, %s, 1, %s, 'x', 'user', 'client')",
        [org_id, sha, f'{{"note":"{email}"}}'],
    )
    pg_query(
        "INSERT INTO note_sessions (org_id, commit_sha, session_key, human_author) VALUES (%s, %s, %s, %s)",
        [org_id, sha, session, f"Bob <{email}>"],
    )
    return {"session": session, "sha": sha}


def note_checksum(pg_query, org_id):
    return pg_query(
        "SELECT md5(coalesce(string_agg(content, '|' ORDER BY commit_sha, version), '')) AS c "
        "FROM note_versions WHERE org_id = %s",
        [org_id],
    )[0]["c"]


def seed_credentials(pg_query, org_id, person):
    token = uuid.uuid4().hex
    pg_query(
        "INSERT INTO oauth_tokens (id, person_id, access_hash, refresh_hash, access_expires_at, refresh_expires_at) "
        "VALUES (gen_random_uuid(), %s, %s, %s, now() + interval '1 day', now() + interval '1 day')",
        [person, f"a-{token}", f"r-{token}"],
    )
    pg_query(
        "INSERT INTO api_keys (id, org_id, name, key_hash, key_prefix, principal_type, person_id, scopes) "
        "VALUES (gen_random_uuid(), %s, 'personal', %s, 'abcd1234', 'personal', %s, '{notes:write}')",
        [org_id, f"k-{token}", person],
    )


def revoked(pg_query, table, person):
    rows = pg_query(f"SELECT revoked_at FROM {table} WHERE person_id = %s", [person])
    return len(rows), sum(1 for r in rows if r["revoked_at"] is not None)


# ---- request validation, list and status ------------------------------------------------------------------


def test_T41_request_validation(stack, pg_query, org):
    """RET-005: a bad mode or scope is 400, an unknown person 404, a member 403, a person of another home org 403."""
    other = org("t41-valid", directory_source="manual")
    admin = stack.session(unique_email("admin"), role="admin")
    member = stack.session(unique_email("member"), role="member")
    bob = person_id(pg_query, stack.session(unique_email()).email)
    stranger_email = unique_email("stranger")
    stack.session(
        stranger_email,
        orgs=[{"slug": other["slug"], "role": "member"}],
        home=other["slug"],
    )
    stranger = person_id(pg_query, stranger_email)

    bad_mode = post_request(admin, bob, "delete-all")
    assert bad_mode.status_code == 400
    assert bad_mode.json()["error"]["code"] == "invalid_request"
    assert post_request(admin, bob, "erasure", scope="galaxy").status_code == 400
    assert post_request(admin, "not-a-uuid", "leaver").status_code == 400
    missing = post_request(admin, str(uuid.uuid4()), "leaver")
    assert missing.status_code == 404
    assert missing.json()["error"]["code"] == "not_found"
    refused = post_request(member, bob, "leaver")
    assert refused.status_code == 403
    assert refused.json()["error"]["code"] == "forbidden"
    foreign = post_request(admin, stranger, "erasure")
    assert foreign.status_code == 403
    assert foreign.json()["error"]["code"] == "forbidden"
    assert (
        pg_query("SELECT 1 FROM erasure_requests WHERE person_id = %s", [stranger])
        == []
    )
    # an erasure request needs the CSRF header like every mutating web call
    bare = admin.client.post(
        admin.stack.base_url + "/v1/admin/erasure",
        json={"person_id": bob, "mode": "leaver"},
    )
    assert bare.status_code in (400, 403)


def test_T41_list_and_status(stack, pg_query, wait_for, org):
    """RET-006: the list is newest first, GET by id shows completed_at and report, another org sees neither."""
    other = org("t41-list", directory_source="manual")
    admin = stack.session(unique_email("admin"), role="admin")
    first = stack.session(unique_email("one"))
    second = stack.session(unique_email("two"))
    one = post_request(admin, person_id(pg_query, first.email), "leaver").json()
    two = post_request(admin, person_id(pg_query, second.email), "leaver").json()
    assert one["status"] == "queued"
    for request in (one, two):
        wait_status(admin, request["id"], wait_for)
    listing = admin.get("/v1/admin/erasure").json()["items"]
    ids = [item["id"] for item in listing]
    assert ids.index(two["id"]) < ids.index(one["id"])
    shown = next(item for item in listing if item["id"] == one["id"])
    assert shown["trigger"] == "admin"
    detail = admin.get(f"/v1/admin/erasure/{one['id']}").json()
    assert detail["status"] == "done"
    assert detail["completed_at"] is not None
    assert detail["report"]["mode"] == "leaver"
    assert admin.get(f"/v1/admin/erasure/{uuid.uuid4()}").status_code == 404
    assert admin.get("/v1/admin/erasure/not-a-uuid").status_code == 404

    # two-org isolation: an admin of another org neither lists nor reads these requests
    foreign_email = unique_email("globex-admin")
    foreign = stack.session(
        foreign_email,
        orgs=[{"slug": other["slug"], "role": "admin"}],
        home=other["slug"],
    )
    headers = {"X-Gitai-Org": other["slug"]}
    assert foreign.get("/v1/admin/erasure", headers=headers).json()["items"] == []
    assert (
        foreign.get(f"/v1/admin/erasure/{one['id']}", headers=headers).status_code
        == 404
    )
    # and an admin of another org cannot ask for the default org's person either
    cross = post_request(
        foreign, person_id(pg_query, first.email), "leaver", headers=headers
    )
    assert cross.status_code == 403


def test_T41_pending_list(stack, pg_query):
    """RET-012: deactivated people of the org with no request, oldest first, due_at = deactivated_at + the setting."""
    admin = stack.session(unique_email("admin"), role="admin")
    old = stack.session(unique_email("old"))
    newer = stack.session(unique_email("newer"))
    active = stack.session(unique_email("active"))
    for session, days in ((old, 20), (newer, 5)):
        pg_query(
            "UPDATE people SET active = false, deactivated_at = now() - make_interval(days => %s) "
            "WHERE lower(primary_email) = lower(%s)",
            [days, session.email],
        )
    items = admin.get("/v1/admin/erasure/pending").json()["items"]
    ids = [item["person_id"] for item in items]
    mine = [person_id(pg_query, s.email) for s in (old, newer)]
    assert [i for i in ids if i in mine] == mine
    assert person_id(pg_query, active.email) not in ids
    first = next(item for item in items if item["person_id"] == mine[0])
    assert first["due_at"] is not None and first["deactivated_at"] < first["due_at"]
    # a request takes the person off the list
    assert post_request(admin, mine[0], "leaver").status_code == 201
    after = [
        i["person_id"] for i in admin.get("/v1/admin/erasure/pending").json()["items"]
    ]
    assert mine[0] not in after and mine[1] in after


# ---- leaver and erasure -----------------------------------------------------------------------------------


def test_T41_leaver(stack, pg_query, ch_query, wait_for):
    """RET-005, RET-006, RET-007: a leaver request revokes credentials and changes nothing else."""
    org_id = default_org(pg_query)["id"]
    admin = stack.session(unique_email("admin"), role="admin")
    bob = stack.session(unique_email())
    bob_id = person_id(pg_query, bob.email)
    seed_credentials(pg_query, org_id, bob_id)
    data = seed_person_data(pg_query, ch_query, org_id, bob_id, bob.email, "leaver")
    checksum = note_checksum(pg_query, org_id)
    assert bob.get("/v1/session").status_code == 200

    created = post_request(admin, bob_id, "leaver")
    assert created.status_code == 201
    assert created.json()["status"] == "queued"
    done = wait_status(admin, created.json()["id"], wait_for)

    assert bob.get("/v1/session").status_code == 401
    for table in ("web_sessions", "oauth_tokens", "api_keys"):
        total, gone = revoked(pg_query, table, bob_id)
        assert total >= 1 and gone == total, table
    person = pg_query(
        "SELECT display_name, primary_email, active FROM people WHERE id = %s", [bob_id]
    )[0]
    assert (
        person["primary_email"].lower() == bob.email.lower()
        and person["active"] is True
    )
    assert session_events(ch_query, org_id, data["session"]) == 2
    assert note_checksum(pg_query, org_id) == checksum
    report = done["report"]
    assert report["mode"] == "leaver"
    assert report["postgres"]["web_sessions_revoked"] >= 1
    assert report["postgres"]["oauth_tokens_revoked"] == 1
    assert report["postgres"]["api_keys_revoked"] == 1
    assert report["postgres"]["person_emails_deleted"] == 0
    assert report["postgres"]["people_row"] == "unchanged"
    assert report["blob"]["raw_uploads"] == "not_touched"
    assert report["clickhouse"]["fact_session_events_deleted"] == 0
    assert report["notes_untouched"]["note_sessions_referencing_person"] == 1


def _email_columns(ch_query):
    return ch_query(
        "SELECT c.table AS t, c.name AS col FROM system.columns c INNER JOIN system.tables s "
        "ON s.database = c.database AND s.name = c.table WHERE c.database = 'gitai' "
        "AND c.name IN ('email', 'author_email', 'committer_email', 'author') "
        "AND s.engine NOT IN ('View', 'MaterializedView', 'Dictionary') "
        "AND c.table NOT IN ('note_sessions', 'note_ranges')"
    )


def test_T41_erasure_full(stack, pg_query, ch_query, wait_for):
    """RET-005 to RET-008: transcripts and raw OTel rows go, emails are pseudonymised, notes stay byte-identical."""
    org_id = default_org(pg_query)["id"]
    admin = stack.session(unique_email("admin"), role="admin")
    bob = stack.session(unique_email())
    bob_id = person_id(pg_query, bob.email)
    seed_credentials(pg_query, org_id, bob_id)
    pg_query(
        "INSERT INTO person_emails (email, person_id, source) VALUES (%s, %s, 'git')",
        [f"alt-{uuid.uuid4().hex[:8]}@home.test", bob_id],
    )
    data = seed_person_data(
        pg_query, ch_query, org_id, bob_id, bob.email.lower(), "full"
    )
    checksum = note_checksum(pg_query, org_id)

    created = post_request(admin, bob_id, "erasure")
    assert created.status_code == 201
    done = wait_status(admin, created.json()["id"], wait_for)

    assert session_events(ch_query, org_id, data["session"]) == 0
    for item in _email_columns(ch_query):
        n = int(
            ch_query(
                f"SELECT count() AS n FROM `{item['t']}` WHERE org_id = {{org:UUID}} "
                f"AND positionCaseInsensitive(`{item['col']}`, {{e:String}}) > 0",
                {"org": org_id, "e": bob.email.lower()},
            )[0]["n"]
        )
        assert n == 0, item
    other_rows = int(
        ch_query(
            "SELECT count() AS n FROM otel_metrics_sum FINAL WHERE ResourceAttributes['gitai.org_id'] = {org:String} "
            "AND ResourceAttributes['user.email'] = {e:String}",
            {"org": org_id, "e": bob.email.lower()},
        )[0]["n"]
    )
    assert other_rows == 0
    assert note_checksum(pg_query, org_id) == checksum
    note = pg_query(
        "SELECT human_author FROM note_sessions WHERE org_id = %s AND session_key = %s",
        [org_id, data["session"]],
    )[0]
    assert bob.email.lower() in note["human_author"].lower()
    report = done["report"]
    assert report["mode"] == "erasure"
    assert report["clickhouse"]["fact_session_events_deleted"] == 2
    assert report["clickhouse"]["otel_raw_rows_deleted"] >= 1
    assert report["clickhouse"]["emails_pseudonymised"]["fact_cc_cost.email"] == 1
    assert report["clickhouse"]["emails_pseudonymised"]["fact_checkpoint.author"] == 1
    assert report["notes_untouched"]["note_sessions_referencing_person"] == 1
    assert report["blob"]["raw_uploads"] == "deleted"
    assert report["postgres"]["org_memberships_deleted"] == 1
    # scope org leaves the deployment-level rows: the person row is pseudonymised only by an approved scope `all`
    assert report["postgres"]["people_row"] == "unchanged"
    assert report["postgres"]["person_emails_deleted"] == 0


def test_T41_erasure_removes_raw(stack, pg_query, wait_for):
    """RET-007: the person's raw batches and held uploads are deleted (rows here; the Blob objects in the integration test)."""
    org_id = default_org(pg_query)["id"]
    admin = stack.session(unique_email("admin"), role="admin")
    bob = stack.session(unique_email())
    bob_id = person_id(pg_query, bob.email)
    other = str(uuid.uuid4())
    ids = []
    for principal, held in ((bob_id, None), (bob_id, bob_id), (other, None)):
        batch = pg_query(
            "INSERT INTO raw_batches (id, org_id, kind, blob_key, size_bytes, principal_id, received_at, held_for_person_id) "
            "VALUES (gen_random_uuid(), %s, 'metrics', %s, 10, %s, now(), %s) RETURNING id",
            [org_id, f"raw/t41/{uuid.uuid4().hex}.json.gz", principal, held],
        )
        ids.append(str(batch[0]["id"]))
    created = post_request(admin, bob_id, "erasure")
    done = wait_status(admin, created.json()["id"], wait_for)
    left = pg_query("SELECT id FROM raw_batches WHERE id = ANY(%s::uuid[])", [ids])
    assert [str(r["id"]) for r in left] == [ids[2]]
    assert done["report"]["blob"]["raw_uploads"] == "deleted"
    assert done["report"]["blob"]["raw_batches_deleted"] == 2


def test_T41_idempotent_and_audited(stack, pg_query, ch_query, wait_for):
    """RET-009, PRV-018: a second request for the same person changes nothing; both runs are in the audit log."""
    org_id = default_org(pg_query)["id"]
    admin = stack.session(unique_email("admin"), role="admin")
    bob = stack.session(unique_email())
    bob_id = person_id(pg_query, bob.email)
    seed_person_data(pg_query, ch_query, org_id, bob_id, bob.email.lower(), "idem")
    first = post_request(admin, bob_id, "erasure").json()["id"]
    wait_status(admin, first, wait_for)
    # the same request run again (a retry, or a replayed job): zero changes
    run_job(pg_query, wait_for, "person_erasure", org_id, {"erasure_request_id": first})
    report = wait_status(admin, first, wait_for)["report"]
    assert report["clickhouse"] == {
        "fact_session_events_deleted": 0,
        "otel_raw_rows_deleted": 0,
        "quarantine_rows_deleted": 0,
        "emails_pseudonymised": {},
    }
    assert report["blob"]["raw_batches_deleted"] == 0
    assert all(v == 0 for k, v in report["postgres"].items() if k != "people_row")
    actions = [
        row["action"]
        for row in pg_query("SELECT action FROM audit_log WHERE target = %s", [first])
    ]
    assert "erasure.request" in actions
    assert actions.count("erasure.done") == 2


def test_T41_erasure_org_scope_leaves_other_orgs(
    stack, pg_query, ch_query, wait_for, org
):
    """RET-007: scope org touches only the request org; the other org's rows, memberships and the person stay."""
    globex = org("t41-globex", directory_source="manual")
    home = default_org(pg_query)
    admin = stack.session(unique_email("admin"), role="admin")
    email = unique_email()
    stack.session(
        email,
        orgs=[
            {"slug": home["slug"], "role": "member"},
            {"slug": globex["slug"], "role": "member"},
        ],
        home=home["slug"],
    )
    bob_id = person_id(pg_query, email)
    acme_data = seed_person_data(pg_query, ch_query, home["id"], bob_id, email, "acme")
    globex_data = seed_person_data(
        pg_query, ch_query, globex["id"], bob_id, email, "globex"
    )

    created = post_request(admin, bob_id, "erasure", scope="org")
    wait_status(admin, created.json()["id"], wait_for)
    assert session_events(ch_query, home["id"], acme_data["session"]) == 0
    assert session_events(ch_query, globex["id"], globex_data["session"]) == 2
    members = pg_query(
        "SELECT org_id FROM org_memberships WHERE person_id = %s", [bob_id]
    )
    assert [str(m["org_id"]) for m in members] == [globex["id"]]
    person = pg_query(
        "SELECT display_name, active FROM people WHERE id = %s", [bob_id]
    )[0]
    assert person["display_name"] != "Former member" and person["active"] is True
    _total, gone = revoked(pg_query, "web_sessions", bob_id)
    assert gone == 0


def test_T41_erasure_all_requires_platform_approval(stack, pg_query):
    """RET-007: scope all is stored as awaiting_platform and queues nothing until a platform superuser approves it."""
    admin = stack.session(unique_email("admin"), role="admin")
    bob = stack.session(unique_email())
    bob_id = person_id(pg_query, bob.email)
    created = post_request(admin, bob_id, "erasure", scope="all")
    assert created.status_code == 201
    body = created.json()
    assert body["status"] == "awaiting_platform"
    assert (
        pg_query(
            "SELECT 1 FROM jobs WHERE kind = 'person_erasure' AND dedupe_key = %s",
            [f"erase:{body['id']}"],
        )
        == []
    )
    row = pg_query(
        "SELECT scope, status, mode FROM erasure_requests WHERE id = %s", [body["id"]]
    )[0]
    assert (row["scope"], row["status"], row["mode"]) == (
        "all",
        "awaiting_platform",
        "erasure",
    )
    actions = [
        r["action"]
        for r in pg_query(
            "SELECT action FROM audit_log WHERE target = %s", [body["id"]]
        )
    ]
    assert actions == ["erasure.request_all"]
    assert bob.get("/v1/session").status_code == 200


@pytest.mark.skip(
    reason="needs T47: POST /v1/platform/erasure-requests/{id}/approve and the superuser email (T48 email.send)"
)
def test_T41_erasure_all_approved_runs_deployment_wide():
    """RET-007: after a superuser approves, the deployment-wide erasure runs and the people row is pseudonymised."""


def test_T41_membership_leaver(stack, org, pg_query, wait_for):
    """RET-012: removing a membership removes the org's rows and revokes credentials only when none is left."""
    a = org(f"t41-lva-{uuid.uuid4().hex[:6]}", directory_source="manual")
    b = org(f"t41-lvb-{uuid.uuid4().hex[:6]}", directory_source="manual")
    email = unique_email("lv")
    person = stack.session(
        email,
        orgs=[
            {"slug": a["slug"], "role": "member", "teams": ["Core"]},
            {"slug": b["slug"], "role": "member"},
        ],
        home=a["slug"],
    )
    pid = person_id(pg_query, email)
    key = person.post(
        "/v1/api-keys", json={"name": "leaver", "principal_type": "personal"}
    )
    assert key.status_code == 201, key.text
    admin_a = stack.session(
        unique_email("adm"), orgs=[{"slug": a["slug"], "role": "admin"}], home=a["slug"]
    )
    admin_b = stack.session(
        unique_email("adm"), orgs=[{"slug": b["slug"], "role": "admin"}], home=b["slug"]
    )

    def key_revoked():
        return pg_query(
            "SELECT revoked_at FROM api_keys WHERE id = %s", [key.json()["id"]]
        )[0]["revoked_at"]

    removed = admin_a.delete(f"/v1/admin/memberships/{pid}")
    assert removed.status_code == 202, removed.text
    request = removed.json()["erasure_request_id"]
    wait_status(admin_a, request, wait_for)
    assert pg_query(
        "SELECT org_id::text AS o FROM org_memberships WHERE person_id = %s", [pid]
    ) == [{"o": b["id"]}]
    assert (
        pg_query(
            "SELECT 1 FROM team_members WHERE org_id = %s AND person_id = %s",
            [a["id"], pid],
        )
        == []
    )
    assert key_revoked() is None  # still a member of the other org
    last = admin_b.delete(f"/v1/admin/memberships/{pid}")
    assert last.status_code == 202, last.text
    wait_status(admin_b, last.json()["erasure_request_id"], wait_for)
    assert pg_query("SELECT 1 FROM org_memberships WHERE person_id = %s", [pid]) == []
    assert key_revoked() is not None  # no membership left


# ---- retention --------------------------------------------------------------------------------------------


def test_T41_transcripts_retention(pg_query, ch_query, wait_for, org):
    """RET-003, TRN-007: with retention_days.transcripts = 1 only the 12-hour-old events stay."""
    fresh = org("t41-trn", settings={"retention_days.transcripts": 1})
    ch_events(ch_query, fresh["id"], "old", age="2 DAY")
    ch_events(ch_query, fresh["id"], "new", age="12 HOUR")
    run_job(pg_query, wait_for, "retention_enforce", fresh["id"])
    assert session_events(ch_query, fresh["id"], "old") == 0
    assert session_events(ch_query, fresh["id"], "new") == 2
    run_job(
        pg_query, wait_for, "retention_enforce", fresh["id"]
    )  # RET-003: the second run deletes nothing
    assert session_events(ch_query, fresh["id"], "new") == 2


def test_T41_null_keeps(pg_query, ch_query, wait_for, org):
    """RET-003: a null retention setting deletes nothing."""
    fresh = org("t41-null", settings={"retention_days.transcripts": None})
    ch_events(ch_query, fresh["id"], "ancient", age="900 DAY")
    run_job(pg_query, wait_for, "retention_enforce", fresh["id"])
    assert session_events(ch_query, fresh["id"], "ancient") == 2


def test_T41_retention_idempotent(pg_query, ch_query, wait_for, org):
    """RET-003: a second run finds nothing more to delete and creates no request."""
    fresh = org("t41-idem", settings={"retention_days.transcripts": 1})
    ch_events(ch_query, fresh["id"], "old", age="3 DAY")
    run_job(pg_query, wait_for, "retention_enforce", fresh["id"])
    run_job(pg_query, wait_for, "retention_enforce", fresh["id"])
    assert session_events(ch_query, fresh["id"], "old") == 0
    assert (
        pg_query("SELECT 1 FROM erasure_requests WHERE org_id = %s", [fresh["id"]])
        == []
    )


def test_T41_review_bodies(pg_query, wait_for, org):
    """RET-004: a review comment older than the setting loses its body and keeps its row."""
    fresh = org("t41-rev", settings={"retention_days.review_bodies": 30})
    repo = str(uuid.uuid4())
    pr = str(uuid.uuid4())
    pg_query(
        "INSERT INTO repos (id, org_id, provider, external_id, full_name, url_normalized, url_key) "
        "VALUES (%s, %s, 'github', %s, %s, %s, %s)",
        [
            repo,
            fresh["id"],
            repo,
            f"acme/{repo}",
            f"https://github.com/acme/{repo}",
            f"https://github.com/acme/{repo}",
        ],
    )
    pg_query(
        "INSERT INTO pull_requests (id, org_id, repo_id, number, external_id, base_ref, head_ref, state, opened_at) "
        "VALUES (%s, %s, %s, 1, %s, 'main', 'f', 'open', now())",
        [pr, fresh["id"], repo, pr],
    )
    base = int(uuid.uuid4().hex[:8], 16) * 10
    for n, days in ((1, 31), (2, 5)):
        pg_query(
            "INSERT INTO pr_review_comments (org_id, github_comment_id, pr_id, path, commit_id, line, body, github_created_at) "
            "VALUES (%s, %s, %s, 'a.py', %s, 3, 'text', now() - make_interval(days => %s))",
            [fresh["id"], base + n, pr, "a" * 40, days],
        )
    run_job(pg_query, wait_for, "retention_enforce", fresh["id"])
    rows = pg_query(
        "SELECT github_comment_id, body, path, line FROM pr_review_comments WHERE org_id = %s ORDER BY github_comment_id",
        [fresh["id"]],
    )
    assert [(r["body"], r["path"], r["line"]) for r in rows] == [
        (None, "a.py", 3),
        ("text", "a.py", 3),
    ]


def test_T41_raw_uploads(pg_query, wait_for, org):
    """RET-003: a raw batch older than 35 days is gone, a 34-day-old one and a held one stay (rows; Blob in the integration test)."""
    fresh = org("t41-raw")
    ids = {}
    for name, days, held in (
        ("old", 36, None),
        ("fresh", 34, None),
        ("held", 60, str(uuid.uuid4())),
    ):
        ids[name] = str(
            pg_query(
                "INSERT INTO raw_batches (id, org_id, kind, blob_key, size_bytes, received_at, held_for_person_id) "
                "VALUES (gen_random_uuid(), %s, 'metrics', %s, 10, now() - make_interval(days => %s), %s) RETURNING id",
                [fresh["id"], f"raw/t41/{uuid.uuid4().hex}.json.gz", days, held],
            )[0]["id"]
        )
    run_job(pg_query, wait_for, "retention_enforce", fresh["id"])
    left = {
        r["id"]
        for r in pg_query(
            "SELECT id::text AS id FROM raw_batches WHERE org_id = %s", [fresh["id"]]
        )
    }
    assert left == {ids["fresh"], ids["held"]}


def test_T41_quarantine(pg_query, ch_query, wait_for):
    """RET-003: the default org's run deletes quarantine rows older than 90 days and keeps the 10-day-old one."""
    service = f"t41-{uuid.uuid4().hex[:8]}"
    for days in (100, 10):
        ch_query(
            "INSERT INTO otel_quarantine.otel_metrics_sum (ServiceName, MetricName, TimeUnix, Value) "
            "SELECT {s:String}, 'm', now64(9) - toIntervalDay({d:UInt32}), 1",
            {"s": service, "d": days},
        )
    run_job(pg_query, wait_for, "retention_enforce", default_org(pg_query)["id"])
    left = ch_query(
        "SELECT count() AS n FROM otel_quarantine.otel_metrics_sum WHERE ServiceName = {s:String}",
        {"s": service},
    )
    assert int(left[0]["n"]) == 1


def test_T41_webhook_deliveries(pg_query, wait_for, org):
    """RET-002, GH-030: deliveries older than 14 days are deleted, the 13-day-old one stays."""
    fresh = org("t41-hook")
    for days in (15, 13):
        pg_query(
            "INSERT INTO webhook_deliveries (id, org_id, delivery_id, event, payload, received_at) "
            "VALUES (gen_random_uuid(), %s, %s, 'push', '{}'::jsonb, now() - make_interval(days => %s))",
            [fresh["id"], f"t41-{uuid.uuid4().hex}", days],
        )
    run_job(pg_query, wait_for, "retention_enforce", fresh["id"])
    rows = pg_query(
        "SELECT received_at FROM webhook_deliveries WHERE org_id = %s", [fresh["id"]]
    )
    assert len(rows) == 1


def test_T41_auto_leaver(stack, pg_query, wait_for, org):
    """RET-012: with leaver_processing_days 30, a person deactivated 31 days ago gets one auto request, one 29 days ago none."""
    fresh = org("t41-auto", directory_source="manual")
    members = {}
    for name, days in (("bob", 31), ("carol", 29)):
        email = unique_email(name)
        stack.session(
            email, orgs=[{"slug": fresh["slug"], "role": "member"}], home=fresh["slug"]
        )
        members[name] = person_id(pg_query, email)
        pg_query(
            "UPDATE people SET active = false, deactivated_at = now() - make_interval(days => %s) WHERE id = %s",
            [days, members[name]],
        )
    run_job(pg_query, wait_for, "retention_enforce", fresh["id"])
    run_job(pg_query, wait_for, "retention_enforce", fresh["id"])
    rows = pg_query(
        "SELECT person_id, mode, trigger, requested_by FROM erasure_requests WHERE org_id = %s",
        [fresh["id"]],
    )
    assert [
        (str(r["person_id"]), r["mode"], r["trigger"], r["requested_by"]) for r in rows
    ] == [(members["bob"], "leaver", "auto", None)]
    actions = pg_query(
        "SELECT action FROM audit_log WHERE org_id = %s AND action = 'erasure.auto_request'",
        [fresh["id"]],
    )
    assert len(actions) == 1
    # the worker runs the request: bob's credentials are revoked
    request_id = pg_query(
        "SELECT id FROM erasure_requests WHERE org_id = %s", [fresh["id"]]
    )[0]["id"]
    wait_for(
        lambda: (
            pg_query("SELECT status FROM erasure_requests WHERE id = %s", [request_id])[
                0
            ]["status"]
            == "done"
        ),
        timeout=120,
        message="the automatic request did not finish",
    )
    # carol is listed as waiting, with the due date
    manager = stack.session(
        unique_email("admin"),
        orgs=[{"slug": fresh["slug"], "role": "admin"}],
        home=fresh["slug"],
    )
    items = manager.get(
        "/v1/admin/erasure/pending", headers={"X-Gitai-Org": fresh["slug"]}
    ).json()["items"]
    assert [i["person_id"] for i in items] == [members["carol"]]
    assert items[0]["due_at"] is not None


# ---- review round -----------------------------------------------------------------------------------------


def test_T41_home_org_survives_an_org_scope_erasure(stack, pg_query, wait_for):
    """RET-005: the erasure removes the home membership; the audit row it leaves keeps follow-up requests possible."""
    admin = stack.session(unique_email("admin"), role="admin")
    bob = stack.session(unique_email())
    bob_id = person_id(pg_query, bob.email)
    first = post_request(admin, bob_id, "erasure")
    assert first.status_code == 201
    wait_status(admin, first.json()["id"], wait_for)
    assert (
        pg_query("SELECT 1 FROM org_memberships WHERE person_id = %s", [bob_id]) == []
    )
    again = post_request(admin, bob_id, "erasure")
    assert again.status_code == 201
    wait_status(admin, again.json()["id"], wait_for)


def test_T41_stale_deactivation_row_is_ignored(stack, pg_query, org):
    """RET-012: a stale person.deactivated row of a re-enabled person does not make the old org their home."""
    other = org("t41-stale", directory_source="manual")
    home = default_org(pg_query)
    admin = stack.session(unique_email("admin"), role="admin")
    email = unique_email()
    stack.session(
        email, orgs=[{"slug": other["slug"], "role": "member"}], home=other["slug"]
    )
    bob_id = person_id(pg_query, email)
    pg_query(
        "INSERT INTO audit_log (id, org_id, action, target, details, at) "
        "VALUES (gen_random_uuid(), %s, 'person.deactivated', %s, '{}'::jsonb, now())",
        [home["id"], bob_id],
    )
    refused = post_request(admin, bob_id, "leaver")
    assert refused.status_code == 403


def test_T41_last_admin_cannot_erase_themselves(stack, pg_query, org):
    """An admin who is the only admin of the org gets 403 for their own erasure or leaver request."""
    fresh = org("t41-last", directory_source="manual")
    email = unique_email("solo")
    solo = stack.session(
        email, orgs=[{"slug": fresh["slug"], "role": "admin"}], home=fresh["slug"]
    )
    headers = {"X-Gitai-Org": fresh["slug"]}
    me = person_id(pg_query, email)
    for mode in ("erasure", "leaver"):
        refused = post_request(solo, me, mode, headers=headers)
        assert refused.status_code == 403
        assert refused.json()["error"]["code"] == "forbidden"
    stack.session(
        unique_email("second"),
        orgs=[{"slug": fresh["slug"], "role": "admin"}],
        home=fresh["slug"],
    )
    assert post_request(solo, me, "leaver", headers=headers).status_code == 201

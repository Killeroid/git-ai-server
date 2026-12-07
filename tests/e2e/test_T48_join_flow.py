"""T48 end-to-end tests: onboarding without directory sync, through the real api, worker, Mailpit and Azurite.

Requirement IDs: IDN-045 (email codes), IDN-047 (the mail), ORG-018 (domains and join requests), ORG-019 (the decision),
ORG-020 (a pending person gets nothing back but the acknowledgement), ORG-021 (held uploads), ORG-022 (release and an
approval after expiry), ORG-023 (purge and expiry), CST-002 (manual seats), ORG-024 (manual teams).

Every test works in an org of its own (the `org` fixture, deleted at teardown) with fresh sessions (`stack.session`, never the
cached `stack.admin`), and finds its rows by unique addresses and SHAs. The stack has Mailpit as its relay (`SMTP_URL`), so
"email not configured" (409 `email_not_configured`) is covered by the api integration tests, where the config can be changed.
"""

import json
import uuid
from datetime import timedelta

import pytest
from lib.stack import WebSession, new_client
from test_I2_scenarios import _committed_event, _committed_rows
from test_T19_otel_tokens import (
    MODE,
    access_token,
    count_rows,
    fixture_requests,
    otel_token,
    post_otlp,
)
from test_T21_cas_bundles import _blob_exists
from test_T41_retention_erasure import run_job

proxy_only = pytest.mark.skipif(
    MODE != "proxy", reason="the api proxy is off outside proxy mode (OTL-021)"
)


CSRF = {"X-Requested-With": "gitai-web"}


def uniq(label="x"):
    return f"{label}-{uuid.uuid4().hex[:8]}"


def make_org(org):
    return org(uniq("t48").lower(), directory_source="manual")


def admin_session(stack, rec, label="admin"):
    email = f"{uniq(label)}@t48.test"
    return email, stack.session(
        email, orgs=[{"slug": rec["slug"], "role": "admin"}], home=rec["slug"]
    )


def pending_session(stack, rec, label="pending"):
    """A person waiting for approval into `rec` (the dev login creates the join request), with a bearer for the CLI routes."""
    email = f"{uniq(label)}@t48.test"
    session = stack.session(email, orgs=[], pending_org=rec["slug"])
    assert session.get("/v1/session").json()["pending"] is True
    return email, session, access_token(stack, session)


def upload_metrics(stack, bearer, sha=None):
    sha = sha or uuid.uuid4().hex + uuid.uuid4().hex[:8]
    event = _committed_event(
        sha, f"https://github.com/acme/{uniq('repo')}", "dev@t48.test"
    )
    response = stack.client.post(
        f"{stack.base_url}/worker/metrics/upload",
        headers={
            "Authorization": f"Bearer {bearer}",
            "Content-Type": "application/json",
        },
        content=json.dumps({"v": 1, "events": [event]}).encode(),
    )
    return sha, response


def held(pg_query, person_id):
    return pg_query(
        "SELECT id::text AS id, kind, blob_key FROM raw_batches WHERE held_for_person_id = %s ORDER BY received_at",
        [person_id],
    )


def request_of(admin, email):
    items = admin.get("/v1/admin/join-requests").json()["items"]
    return next(i for i in items if i["email"].lower() == email.lower())


def message_with(mailbox, address, text, wait_for, timeout=30):
    """The newest message to `address` whose subject contains `text` (the sign-in code mail comes first)."""

    def find():
        message = mailbox.latest(address, timeout=timeout)
        return message if text.lower() in message["Subject"].lower() else None

    return wait_for(
        find, timeout=timeout, message=f"no message to {address} about {text!r}"
    )


# ---- the join flow -----------------------------------------------------------------------------------------------------


def test_T48_join_flow(stack, org, mailbox, pg_query, ch_query, wait_for):
    """IDN-045, ORG-018 to ORG-022: a code sign-in from an allowed domain, a held upload, approval, release."""
    rec = make_org(org)
    admin_email, admin = admin_session(stack, rec)
    domain = f"{uniq('co')}.test"
    assert (
        admin.request(
            "PATCH", "/v1/admin/org", json={"email_code_enabled": True}
        ).status_code
        == 200
    )
    assert (
        admin.post("/v1/admin/email-domains", json={"domain": domain}).status_code
        == 202
    )
    # a claim is pending until a platform operator approves it (TS31 item 1); then the domain works
    operator = stack.session(
        f"{uniq('ops')}@t48.test", orgs=[], platform_role="operator"
    )
    assert admin.get("/v1/admin/email-domains").json()["items"] == [
        {"domain": domain, "status": "pending"}
    ]
    approved_domain = operator.post(
        f"/v1/platform/email-domain-claims/{domain}/approve"
    )
    assert approved_domain.status_code == 200, approved_domain.text
    assert (
        admin.get("/v1/admin/email-domains").json()["items"][0]["status"] == "approved"
    )

    # a stranger from the domain asks for a code and signs in: pending
    email = f"new-{uuid.uuid4().hex[:8]}@{domain}"
    client = new_client()
    asked = client.post(
        f"{stack.base_url}/auth/email-code/request",
        json={"email": email},
        headers=CSRF,
    )
    assert asked.status_code == 202
    code = mailbox.code_for(email)
    verified = client.post(
        f"{stack.base_url}/auth/email-code/verify",
        json={"email": email, "code": code},
        headers=CSRF,
    )
    assert verified.status_code == 200, verified.text
    newcomer = WebSession(stack, email, client)
    assert newcomer.get("/v1/session").json()["pending"] is True
    # without the browser header the routes answer 403 (and the code stays usable)
    assert (
        client.post(
            f"{stack.base_url}/auth/email-code/verify",
            json={"email": email, "code": code},
        ).status_code
        == 403
    )
    # the code is single use
    assert (
        client.post(
            f"{stack.base_url}/auth/email-code/verify",
            json={"email": email, "code": code},
            headers=CSRF,
        ).status_code
        == 400
    )
    # the org's admin was told (IDN-047)
    assert "join" in mailbox.latest(admin_email)["Subject"].lower()
    item = request_of(admin, email)
    assert item["status"] == "pending"

    # a pending person sees nothing (ORG-020) but their uploads are acknowledged and held (ORG-021)
    assert newcomer.get("/v1/api-keys").json()["error"]["code"] == "pending_approval"
    bearer = access_token(stack, newcomer)
    sha, uploaded = upload_metrics(stack, bearer)
    assert uploaded.status_code == 200, uploaded.text
    person_id = newcomer.person_id
    batches = held(pg_query, person_id)
    assert [b["kind"] for b in batches] == ["metrics"]
    assert batches[0]["blob_key"].startswith(f"raw/pending/{person_id}/metrics/")
    assert _committed_rows(ch_query, sha) == 0
    assert request_of(admin, email)["held_batches"] == 1

    # approval: member, release by the worker through the api's internal route (ORG-022)
    approved = admin.post(
        f"/v1/admin/join-requests/{item['id']}/approve", json={"role": "member"}
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["release"] == "queued"
    wait_for(
        lambda: held(pg_query, person_id) == [], timeout=120, message="batch still held"
    )
    wait_for(
        lambda: _committed_rows(ch_query, sha) == 1,
        timeout=60,
        message="event not ingested",
    )
    assert not _blob_exists("raw", batches[0]["blob_key"])
    assert (
        pg_query(
            "SELECT count(*)::int AS n FROM audit_log WHERE org_id = %s AND action = 'pending.release'",
            [rec["id"]],
        )[0]["n"]
        == 1
    )
    # the decision mail states how long held data is kept
    assert "7 days" in message_with(mailbox, email, "approved", wait_for)["Text"]
    info = newcomer.get("/v1/session").json()
    assert info["pending"] is False and info["home_org_slug"] == rec["slug"]
    # run twice: approving again changes nothing
    again = admin.post(
        f"/v1/admin/join-requests/{item['id']}/approve", json={"role": "admin"}
    )
    assert again.status_code == 200
    assert (
        pg_query(
            "SELECT role FROM org_memberships WHERE org_id = %s AND person_id = %s",
            [rec["id"], person_id],
        )[0]["role"]
        == "member"
    )
    assert (
        pg_query(
            "SELECT count(*)::int AS n FROM jobs WHERE dedupe_key = %s",
            [f"prel:{item['id']}"],
        )[0]["n"]
        == 1
    )


@proxy_only
def test_T48_otlp_release(stack, org, ch_query, pg_query, wait_for):
    """ORG-021, ORG-022, T19-R6: a pending person's OTLP is held and, after approval, reaches the collector for their org."""
    rec = make_org(org)
    _, admin = admin_session(stack, rec)
    email, pending, bearer = pending_session(stack, rec)
    token = otel_token(stack, bearer).json()["token"]
    sid = str(uuid.uuid4())
    responses = post_otlp(stack, fixture_requests(sid), token)
    assert all(200 <= r.status_code < 300 for r in responses), [
        (r.status_code, r.text[:200]) for r in responses
    ]
    person_id = pending.person_id
    batches = held(pg_query, person_id)
    assert {b["kind"] for b in batches} >= {"otlp_metrics", "otlp_logs"}
    assert all(b["blob_key"].startswith(f"raw/pending/{person_id}/") for b in batches)
    assert count_rows(ch_query, sid) == 0
    item = request_of(admin, email)
    assert (
        admin.post(
            f"/v1/admin/join-requests/{item['id']}/approve", json={"role": "member"}
        ).status_code
        == 200
    )
    wait_for(lambda: held(pg_query, person_id) == [], timeout=120, message="still held")
    wait_for(
        lambda: count_rows(ch_query, sid) > 0, timeout=90, message="no rows in otel_*"
    )


def test_T48_reject_purges_and_mails(stack, org, mailbox, pg_query, wait_for):
    """ORG-019, ORG-023, IDN-047: rejection deletes what was held, audits counts and mails the reason."""
    rec = make_org(org)
    admin_email, admin = admin_session(stack, rec)
    email, pending, bearer = pending_session(stack, rec)
    # the join request mail reached the admin
    assert "join" in mailbox.latest(admin_email)["Subject"].lower()
    _, uploaded = upload_metrics(stack, bearer)
    assert uploaded.status_code == 200
    person_id = pending.person_id
    batches = held(pg_query, person_id)
    assert len(batches) == 1
    item = request_of(admin, email)
    rejected = admin.post(
        f"/v1/admin/join-requests/{item['id']}/reject",
        json={"reason": "not on the team"},
    )
    assert rejected.status_code == 200
    wait_for(lambda: held(pg_query, person_id) == [], timeout=120, message="still held")
    assert not _blob_exists("raw", batches[0]["blob_key"])
    audit = pg_query(
        "SELECT details FROM audit_log WHERE org_id = %s AND action = 'pending.purge'",
        [rec["id"]],
    )
    assert len(audit) == 1 and audit[0]["details"]["batches"] == 1
    message = message_with(mailbox, email, "not approved", wait_for)
    assert "not on the team" in message["Text"]
    assert (
        pg_query("SELECT 1 FROM org_memberships WHERE person_id = %s", [person_id])
        == []
    )


def test_T48_approve_expired_releases_nothing(stack, org, clock, pg_query, wait_for):
    """ORG-022, ORG-023: after the expiry job ran, approving adds the member, says nothing was released and leaves nothing held."""
    rec = make_org(org)
    admin_email = f"{uniq('admin')}@t48.test"
    admin = stack.session(
        admin_email, orgs=[{"slug": rec["slug"], "role": "admin"}], home=rec["slug"]
    )
    email, pending, bearer = pending_session(stack, rec)
    _, uploaded = upload_metrics(stack, bearer)
    assert uploaded.status_code == 200
    person_id = pending.person_id
    batches = held(pg_query, person_id)
    assert len(batches) == 1
    item = request_of(admin, email)

    clock.advance(timedelta(days=8))  # pending_upload_hold_days defaults to 7
    admin = stack.session(  # the 12-hour sessions of the old clock are gone
        admin_email, orgs=[{"slug": rec["slug"], "role": "admin"}], home=rec["slug"]
    )
    run_job(pg_query, wait_for, "join_request_expiry", rec["id"])
    assert (
        pg_query("SELECT status FROM org_join_requests WHERE id = %s", [item["id"]])[0][
            "status"
        ]
        == "expired"
    )
    assert held(pg_query, person_id) == []
    assert not _blob_exists("raw", batches[0]["blob_key"])

    approved = admin.post(
        f"/v1/admin/join-requests/{item['id']}/approve", json={"role": "member"}
    )
    assert approved.status_code == 200, approved.text
    assert approved.json()["release"] == "none"
    assert "nothing was released" in approved.json()["message"]
    assert (
        pg_query(
            "SELECT role FROM org_memberships WHERE org_id = %s AND person_id = %s",
            [rec["id"], person_id],
        )[0]["role"]
        == "member"
    )
    assert held(pg_query, person_id) == []
    assert (
        pg_query("SELECT 1 FROM jobs WHERE dedupe_key = %s", [f"prel:{item['id']}"])
        == []
    )


# ---- manual seats and teams ---------------------------------------------------------------------------------------------


def test_T48_manual_seats(stack, org, pg_query):
    """CST-002: PUT /v1/admin/seats/claude_code writes `manual` seat_assignments rows for the org."""
    rec = make_org(org)
    _, admin = admin_session(stack, rec)
    people = []
    for label in ("a", "b"):
        email = f"{uniq(label)}@t48.test"
        stack.session(
            email, orgs=[{"slug": rec["slug"], "role": "member"}], home=rec["slug"]
        )
        people.append(
            pg_query(
                "SELECT id::text AS id FROM people WHERE lower(primary_email) = %s",
                [email],
            )[0]["id"]
        )
    done = admin.put("/v1/admin/seats/claude_code", json={"person_ids": people})
    assert done.status_code == 200, done.text
    rows = pg_query(
        "SELECT person_id::text AS person_id, source FROM seat_assignments WHERE org_id = %s AND product = 'claude_code' ORDER BY person_id",
        [rec["id"]],
    )
    assert rows == [{"person_id": p, "source": "manual"} for p in sorted(people)]
    # narrowing removes the manual row and nothing else
    admin.put("/v1/admin/seats/claude_code", json={"person_ids": people[:1]})
    assert [
        r["person_id"]
        for r in pg_query(
            "SELECT person_id::text AS person_id FROM seat_assignments WHERE org_id = %s",
            [rec["id"]],
        )
    ] == people[:1]


def test_T48_manual_teams(stack, org, pg_query):
    """ORG-024: create a team under another, set members, rename, delete (409 with sub-teams)."""
    rec = make_org(org)
    _, admin = admin_session(stack, rec)
    member_email = f"{uniq('m')}@t48.test"
    stack.session(
        member_email, orgs=[{"slug": rec["slug"], "role": "member"}], home=rec["slug"]
    )
    member = pg_query(
        "SELECT id::text AS id FROM people WHERE lower(primary_email) = %s",
        [member_email],
    )[0]["id"]
    parent = admin.post("/v1/admin/teams", json={"name": uniq("parent")}).json()["id"]
    child = admin.post(
        "/v1/admin/teams", json={"name": uniq("child"), "parent_team_id": parent}
    ).json()["id"]
    assert (
        admin.put(
            f"/v1/admin/teams/{child}/members", json={"person_ids": [member]}
        ).json()["member_count"]
        == 1
    )
    assert (
        admin.request(
            "PATCH", f"/v1/admin/teams/{child}", json={"name": uniq("renamed")}
        ).status_code
        == 200
    )
    assert admin.delete(f"/v1/admin/teams/{parent}").status_code == 409
    assert admin.delete(f"/v1/admin/teams/{child}").status_code == 204
    assert admin.delete(f"/v1/admin/teams/{parent}").status_code == 204
    assert (
        pg_query(
            "SELECT 1 FROM teams WHERE org_id = %s AND source = 'manual'", [rec["id"]]
        )
        == []
    )

"""The `org` fixture's SQL: an extra org inserted directly, test only (09 section 10 G36 item 19, G39 item 8)."""

import json
import uuid

import psycopg
from psycopg import sql
from psycopg.rows import dict_row

ROLE_TABLES_QUERY = """
SELECT c.table_name FROM information_schema.columns c
JOIN information_schema.tables t USING (table_schema, table_name)
WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE'
  AND c.column_name = 'org_id' AND c.table_name <> 'orgs'
"""


def create_org(
    connect_url, slug, entra_groups=(), directory_source="entra", settings=None
):
    """Insert the org, its `org_entra_groups`, its settings and a copy of the default org's per-org job schedules."""
    org_id = str(uuid.uuid4())
    with psycopg.connect(connect_url, autocommit=False, row_factory=dict_row) as conn:
        conn.execute(
            "INSERT INTO orgs (id, name, slug, directory_source) VALUES (%s, %s, %s, %s)",
            (org_id, slug.capitalize(), slug, directory_source),
        )
        for group_id in entra_groups:
            conn.execute(
                "INSERT INTO org_entra_groups (org_id, group_id) VALUES (%s, %s)",
                (org_id, group_id),
            )
        for key, value in (settings or {}).items():
            conn.execute(
                "INSERT INTO settings (org_id, key, value) VALUES (%s, %s, %s::jsonb)",
                (org_id, key, json.dumps(value)),
            )
        conn.execute(
            """INSERT INTO job_schedules (id, org_id, name, interval_seconds, next_run_at)
               SELECT gen_random_uuid(), %s, name, interval_seconds, now()
               FROM job_schedules WHERE org_id = (SELECT id FROM orgs WHERE is_default)""",
            (org_id,),
        )
    return {"id": org_id, "slug": slug}


def delete_org(connect_url, org_id):
    """Delete the org and every row that carries its id. `replica` role skips foreign-key checks (superuser login)."""
    with psycopg.connect(connect_url, autocommit=False, row_factory=dict_row) as conn:
        conn.execute("SET session_replication_role = replica")
        for row in conn.execute(ROLE_TABLES_QUERY).fetchall():
            conn.execute(
                sql.SQL("DELETE FROM {} WHERE org_id = %s").format(
                    sql.Identifier(row["table_name"])
                ),
                (org_id,),
            )
        conn.execute("DELETE FROM orgs WHERE id = %s", (org_id,))

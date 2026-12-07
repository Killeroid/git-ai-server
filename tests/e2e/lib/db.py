"""Database helpers: ClickHouse over HTTP and Postgres through psycopg (09 section 8.2, section 10 G39 item 6)."""

import json
import os

import httpx
import psycopg
from psycopg.rows import dict_row


def pg_query(sql, params=None):
    """Run `sql` as the schema owner (MIGRATE_DATABASE_URL), so row-level security does not hide rows."""
    with psycopg.connect(
        os.environ["MIGRATE_DATABASE_URL"], autocommit=True, row_factory=dict_row
    ) as conn:
        cursor = conn.execute(sql, params)
        return cursor.fetchall() if cursor.description is not None else []


def ch_query(sql, params=None):
    """Run `sql` over the ClickHouse HTTP interface as JSONEachRow; `params` fill `{name:Type}` placeholders.

    UInt64 and Int64 values come back as strings (ClickHouse's default JSON quoting), like in the server.
    """
    query = {"database": os.environ.get("CLICKHOUSE_DB", "gitai")}
    for name, value in (params or {}).items():
        query[f"param_{name}"] = value
    response = httpx.post(
        os.environ["CLICKHOUSE_URL"],
        params=query,
        content=f"{sql.rstrip().rstrip(';')} FORMAT JSONEachRow".encode(),
        auth=(os.environ["CLICKHOUSE_USER"], os.environ["CLICKHOUSE_PASSWORD"]),
        timeout=30,
        trust_env=False,
    )
    if response.status_code != 200:
        raise AssertionError(
            f"ClickHouse {response.status_code}: {response.text[:500]}"
        )
    return [json.loads(line) for line in response.text.splitlines() if line.strip()]

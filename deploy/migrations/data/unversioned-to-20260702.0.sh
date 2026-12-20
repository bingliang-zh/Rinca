#!/usr/bin/env bash
set -euo pipefail

DATA_DIR=""
FROM_VERSION=""
TO_VERSION=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --data-dir)
      DATA_DIR="${2:-}"
      shift 2
      ;;
    --from)
      FROM_VERSION="${2:-}"
      shift 2
      ;;
    --to)
      TO_VERSION="${2:-}"
      shift 2
      ;;
    *)
      echo "unknown argument: $1" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$DATA_DIR" || "$FROM_VERSION" != "unversioned" || "$TO_VERSION" != "20260702.0" ]]; then
  echo "usage: $0 --data-dir DIR --from unversioned --to 20260702.0" >&2
  exit 2
fi

mkdir -p "$DATA_DIR"

python3 - "$DATA_DIR" <<'PY'
import json
import os
import shutil
import sqlite3
import sys
import tarfile
from datetime import datetime, timezone

data_dir = sys.argv[1]
hub_db = os.path.join(data_dir, "hub.db")
legacy_db = os.path.join(data_dir, "requests.db")
legacy_files = [
    name
    for name in ("api-keys.json", "requests.db", "requests.db-wal", "requests.db-shm")
    if os.path.exists(os.path.join(data_dir, name))
]
backup_files = set(legacy_files)
if os.path.exists(os.path.join(data_dir, "credentials.json")):
    backup_files.add("credentials.json")

if backup_files:
    stamp = datetime.now(timezone.utc).strftime("%Y%m%d-%H%M%S")
    backup_name = f"pre-hub-db-migration-{stamp}.tar.gz"
    backup_path = os.path.join(data_dir, backup_name)
    with tarfile.open(backup_path, "w:gz") as archive:
        for name in sorted(backup_files):
            archive.add(os.path.join(data_dir, name), arcname=name)

if os.path.exists(legacy_db):
    legacy_con = sqlite3.connect(legacy_db)
    try:
        legacy_con.execute("PRAGMA wal_checkpoint(FULL)")
    finally:
        legacy_con.close()
    if not os.path.exists(hub_db):
        shutil.copyfile(legacy_db, hub_db)

con = sqlite3.connect(hub_db)
con.row_factory = sqlite3.Row


def table_exists(name):
    row = con.execute(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
        (name,),
    ).fetchone()
    return row is not None


def column_names(table):
    return {row["name"] for row in con.execute(f"PRAGMA table_info({table})")}


def column_expr(columns, name, fallback):
    return name if name in columns else fallback


def create_requests_table(name="requests"):
    con.execute(
        f"""
        CREATE TABLE IF NOT EXISTS {name} (
          request_id         TEXT PRIMARY KEY,
          timestamp          INTEGER NOT NULL,
          api_key_id         TEXT,
          provider           TEXT,
          public_path        TEXT,
          upstream_path      TEXT,
          model              TEXT,
          input_tokens       INTEGER,
          output_tokens      INTEGER,
          cache_read_tokens  INTEGER,
          cache_write_tokens INTEGER,
          reasoning_enabled  INTEGER,
          reasoning_effort   TEXT,
          status             INTEGER,
          error              TEXT,
          duration_ms        INTEGER,
          stream             INTEGER DEFAULT 0,
          metadata           TEXT
        )
        """
    )


def ensure_requests_schema():
    if not table_exists("requests"):
        create_requests_table()
    else:
        columns = column_names("requests")
        needs_rebuild = (
            "cost_usd" in columns
            or "provider" not in columns
            or "public_path" not in columns
            or "upstream_path" not in columns
            or "reasoning_enabled" not in columns
            or "reasoning_effort" not in columns
        )
        if needs_rebuild:
            create_requests_table("requests_new")
            select_exprs = [
                column_expr(columns, "request_id", "lower(hex(randomblob(16)))"),
                column_expr(columns, "timestamp", "0"),
                column_expr(columns, "api_key_id", "NULL"),
                column_expr(columns, "provider", "NULL"),
                column_expr(columns, "public_path", "NULL"),
                column_expr(columns, "upstream_path", "NULL"),
                column_expr(columns, "model", "NULL"),
                column_expr(columns, "input_tokens", "NULL"),
                column_expr(columns, "output_tokens", "NULL"),
                column_expr(columns, "cache_read_tokens", "NULL"),
                column_expr(columns, "cache_write_tokens", "NULL"),
                column_expr(columns, "reasoning_enabled", "NULL"),
                column_expr(columns, "reasoning_effort", "NULL"),
                column_expr(columns, "status", "NULL"),
                column_expr(columns, "error", "NULL"),
                column_expr(columns, "duration_ms", "NULL"),
                column_expr(columns, "stream", "0"),
                column_expr(columns, "metadata", "NULL"),
            ]
            con.execute(
                f"""
                INSERT INTO requests_new (
                  request_id, timestamp, api_key_id, provider, public_path,
                  upstream_path, model, input_tokens, output_tokens, cache_read_tokens,
                  cache_write_tokens, reasoning_enabled, reasoning_effort, status,
                  error, duration_ms, stream, metadata
                )
                SELECT {", ".join(select_exprs)}
                FROM requests
                """
            )
            con.execute("DROP TABLE requests")
            con.execute("ALTER TABLE requests_new RENAME TO requests")

    con.execute("CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(timestamp)")
    con.execute("CREATE INDEX IF NOT EXISTS idx_requests_key ON requests(api_key_id)")
    con.execute("CREATE INDEX IF NOT EXISTS idx_requests_model ON requests(model)")
    con.execute("CREATE INDEX IF NOT EXISTS idx_requests_provider ON requests(provider)")


try:
    con.execute("PRAGMA journal_mode = WAL")
    con.execute("PRAGMA synchronous = NORMAL")
    con.execute("PRAGMA foreign_keys = ON")
    con.executescript(
        """
        CREATE TABLE IF NOT EXISTS api_keys (
          id           TEXT PRIMARY KEY,
          name         TEXT NOT NULL,
          key_hash     TEXT NOT NULL UNIQUE,
          key_prefix   TEXT NOT NULL,
          created_at   INTEGER NOT NULL,
          last_used_at INTEGER,
          enabled      INTEGER NOT NULL DEFAULT 1
        );

        CREATE TABLE IF NOT EXISTS api_key_providers (
          api_key_id  TEXT NOT NULL,
          provider_id TEXT NOT NULL,
          enabled     INTEGER NOT NULL DEFAULT 1,
          PRIMARY KEY (api_key_id, provider_id),
          FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
        );

        CREATE TABLE IF NOT EXISTS sessions (
          sid     TEXT PRIMARY KEY,
          expires INTEGER NOT NULL,
          data    TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_api_keys_hash ON api_keys(key_hash);
        """
    )
    ensure_requests_schema()

    api_keys_path = os.path.join(data_dir, "api-keys.json")
    if os.path.exists(api_keys_path):
        with open(api_keys_path, "r", encoding="utf-8") as handle:
            legacy_keys = json.load(handle)
        if not isinstance(legacy_keys, list):
            raise SystemExit("api-keys.json must contain an array")

        providers = ["copilot"]
        if os.environ.get("SELF_HOST_BASE_URL", "").strip():
            providers.append("self-host")

        for key in legacy_keys:
            if not isinstance(key, dict):
                continue
            required = ("id", "name", "keyHash", "keyPrefix", "createdAt")
            if not all(field in key for field in required):
                continue
            con.execute(
                """
                INSERT OR IGNORE INTO api_keys
                  (id, name, key_hash, key_prefix, created_at, last_used_at, enabled)
                VALUES (?, ?, ?, ?, ?, ?, ?)
                """,
                (
                    key["id"],
                    key["name"],
                    key["keyHash"],
                    key["keyPrefix"],
                    key["createdAt"],
                    key.get("lastUsedAt"),
                    0 if key.get("enabled") is False else 1,
                ),
            )
            for provider in providers:
                con.execute(
                    """
                    INSERT OR IGNORE INTO api_key_providers
                      (api_key_id, provider_id, enabled)
                    VALUES (?, ?, 1)
                    """,
                    (key["id"], provider),
                )

    con.commit()
finally:
    con.close()

for name in legacy_files:
    try:
        os.remove(os.path.join(data_dir, name))
    except FileNotFoundError:
        pass
PY

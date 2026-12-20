#!/usr/bin/env bash
set -euo pipefail

[[ $# -eq 6 && "$1" == --data-dir && "$3" == --from && "$4" == 20260702.0 && "$5" == --to && "$6" == 20260702.1 ]] || {
  echo 'Expected --data-dir DIR --from 20260702.0 --to 20260702.1' >&2
  exit 2
}
python3 - "$2/hub.db" <<'PY'
import sqlite3
import sys
from pathlib import Path

with sqlite3.connect(Path(sys.argv[1]).resolve().as_uri() + '?mode=rw', uri=True) as db:
    db.executescript('''
        BEGIN IMMEDIATE;
        CREATE TABLE IF NOT EXISTS fleet_workspaces (
            api_key_id TEXT NOT NULL, id TEXT NOT NULL, name TEXT NOT NULL,
            name_key TEXT NOT NULL, is_default INTEGER NOT NULL DEFAULT 0,
            data TEXT, position INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL,
            PRIMARY KEY (api_key_id, id), UNIQUE (api_key_id, name_key)
        );
        CREATE UNIQUE INDEX IF NOT EXISTS fleet_one_default
            ON fleet_workspaces(api_key_id) WHERE is_default = 1;
        CREATE TABLE IF NOT EXISTS fleet_workspace_clients (
            api_key_id TEXT NOT NULL, workspace_id TEXT NOT NULL, client_id TEXT NOT NULL,
            sequence INTEGER NOT NULL, payload_hash TEXT NOT NULL,
            PRIMARY KEY (api_key_id, workspace_id, client_id)
        );
    ''')
    columns = {row[1] for row in db.execute('PRAGMA table_info(fleet_workspaces)')}
    if 'position' not in columns:
        db.execute('ALTER TABLE fleet_workspaces ADD COLUMN position INTEGER')
    legacy_order = 'order_key, rowid' if 'order_key' in columns else 'rowid'
    # The expression is selected from two fixed SQL fragments, never stored data.
    db.execute(f'''WITH ranked AS (
        SELECT rowid, row_number() OVER (PARTITION BY api_key_id ORDER BY {legacy_order}) - 1 AS position
        FROM fleet_workspaces
    ) UPDATE fleet_workspaces SET position = (SELECT position FROM ranked WHERE ranked.rowid = fleet_workspaces.rowid)
    {' ' if 'order_key' in columns else 'WHERE position IS NULL'}''')
    if 'order_key' in columns:
        db.execute('DROP INDEX IF EXISTS fleet_workspace_order')
        db.execute('ALTER TABLE fleet_workspaces DROP COLUMN order_key')
    db.execute('CREATE INDEX IF NOT EXISTS fleet_workspace_position ON fleet_workspaces(api_key_id, position)')
PY

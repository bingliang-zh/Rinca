#!/usr/bin/env bash
set -euo pipefail
[[ $# == 6 && $1 == --data-dir && $3 == --from && $4 == 20260702.7 && $5 == --to && $6 == 20260702.8 ]] || exit 2
python3 - "$2/hub.db" <<'PY'
import sqlite3,sys
from pathlib import Path
with sqlite3.connect(Path(sys.argv[1]).resolve().as_uri()+'?mode=rw',uri=True) as db:
    db.execute('BEGIN IMMEDIATE')
    tables={row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table'")}
    # Unified enrollment kernel (spec 63), hard cut: legacy enrollment rows
    # and their multi-credential columns retire without migration; every
    # device re-enrolls with the new one-line command.
    db.execute('DROP TABLE IF EXISTS device_compat_enrollments')
    if 'fleet_devices' in tables and 'token_hash' in {
        row[1] for row in db.execute('PRAGMA table_info(fleet_devices)')
    }:
        # Spec 63 hard cut: the unified redeem returns a fresh device token,
        # so every pre-existing Fleet credential is retired with the join.
        db.execute('UPDATE fleet_devices SET token_hash = NULL WHERE token_hash IS NOT NULL')
    # Endpoints keyed by the retired enrollment identity die with it; every
    # device re-enrolls and its endpoint returns as engine:<new-id>. Older
    # fixture databases may predate the endpoint table entirely.
    if 'self_host_endpoints' in tables:
        db.execute("DELETE FROM self_host_endpoints WHERE id LIKE 'device-compat:%'")
    db.execute('''CREATE TABLE IF NOT EXISTS engine_enrollments (
      id         TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      name_hint  TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      used_at    INTEGER,
      device_id  TEXT,
      device_profile TEXT,
      device_name TEXT,
      device_token_hash TEXT,
      control_enabled INTEGER NOT NULL DEFAULT 0,
      tailnet_key_id TEXT,
      hardware_origin TEXT,
      hardware_hub_id TEXT,
      revoked_at INTEGER
    )''')
    db.execute('''CREATE TABLE IF NOT EXISTS fleet_enrollments (
      id TEXT PRIMARY KEY,
      api_key_id TEXT NOT NULL,
      token_hash TEXT NOT NULL UNIQUE,
      tag TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      used_at INTEGER,
      revoked_at INTEGER,
      device_id TEXT
    )''')
    db.execute('CREATE INDEX IF NOT EXISTS fleet_enrollments_owner ON fleet_enrollments(api_key_id)')
PY

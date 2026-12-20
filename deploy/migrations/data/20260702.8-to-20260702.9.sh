#!/usr/bin/env bash
set -euo pipefail
[[ $# == 6 && $1 == --data-dir && $3 == --from && $4 == 20260702.8 && $5 == --to && $6 == 20260702.9 ]] || exit 2
python3 - "$2/hub.db" <<'PY'
import sqlite3,sys
from pathlib import Path
with sqlite3.connect(Path(sys.argv[1]).resolve().as_uri()+'?mode=rw',uri=True) as db:
    db.execute('BEGIN IMMEDIATE')
    # Spec 63 structure alignment: an engine device is a row of its own table,
    # structurally parallel to fleet_devices. Completed enrollments move their
    # device columns verbatim; the enrollment row keeps enrollment-protocol
    # state only. No re-enrollment is required by this step alone.
    db.execute('''CREATE TABLE IF NOT EXISTS engine_devices (
      id TEXT PRIMARY KEY,
      enrollment_id TEXT NOT NULL UNIQUE REFERENCES engine_enrollments(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      platform TEXT NOT NULL DEFAULT 'Linux',
      device_profile TEXT,
      token_hash TEXT UNIQUE,
      control_enabled INTEGER NOT NULL DEFAULT 0,
      hardware_origin TEXT,
      hardware_hub_id TEXT
    )''')
    cols={row[1] for row in db.execute('PRAGMA table_info(engine_enrollments)')}
    if 'device_name' in cols:
        db.execute('''INSERT OR IGNORE INTO engine_devices
          (id, enrollment_id, name, device_profile, token_hash, control_enabled, hardware_origin, hardware_hub_id)
          SELECT id, id, device_name, device_profile, device_token_hash, control_enabled, hardware_origin, hardware_hub_id
          FROM engine_enrollments WHERE used_at IS NOT NULL AND device_name IS NOT NULL''')
        db.execute('DROP INDEX IF EXISTS idx_engine_device_token')
        for column in ['device_profile', 'device_name', 'device_token_hash', 'control_enabled', 'hardware_origin', 'hardware_hub_id']:
            if column in {row[1] for row in db.execute('PRAGMA table_info(engine_enrollments)')}:
                db.execute(f'ALTER TABLE engine_enrollments DROP COLUMN {column}')
    fecols={row[1] for row in db.execute('PRAGMA table_info(fleet_enrollments)')}
    if 'tailnet_key_id' not in fecols:
        # Fleet tailnet admission (spec 63): the enrollment row holds the minted
        # PreAuthKey id, the key sealed to the enrollment-token holder, and the
        # key expiry, so a lost admission reply replays and the join stays
        # verifiable server-side before the token is consumed.
        db.execute('ALTER TABLE fleet_enrollments ADD COLUMN tailnet_key_id TEXT')
    if 'tailnet_key_box' not in fecols:
        db.execute('ALTER TABLE fleet_enrollments ADD COLUMN tailnet_key_box TEXT')
    if 'tailnet_key_expires_at' not in fecols:
        db.execute('ALTER TABLE fleet_enrollments ADD COLUMN tailnet_key_expires_at INTEGER')
    quick=db.execute('PRAGMA quick_check').fetchone()
    assert quick[0]=='ok', quick
PY

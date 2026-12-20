#!/usr/bin/env bash
set -euo pipefail

[[ $# -eq 6 && "$1" == --data-dir && "$3" == --from && "$4" == 20260702.5 && "$5" == --to && "$6" == 20260702.6 ]] || {
  echo 'Expected --data-dir DIR --from 20260702.5 --to 20260702.6' >&2
  exit 2
}
python3 - "$2/hub.db" <<'PY'
import sqlite3
import sys
from pathlib import Path

with sqlite3.connect(Path(sys.argv[1]).resolve().as_uri() + '?mode=rw', uri=True) as db:
    db.execute('BEGIN IMMEDIATE')
    columns = {row[1] for row in db.execute('PRAGMA table_info(device_compat_enrollments)')}
    for column, column_type in (
        ('monitor_token', 'TEXT'), ('control_token', 'TEXT'), ('hardware_origin', 'TEXT'),
        ('hardware_hub_id', 'TEXT'), ('continuation_token_hash', 'TEXT'), ('tailnet_key_box', 'TEXT'),
        ('tailnet_key_expires_at', 'INTEGER'), ('tailnet_recovering', 'INTEGER'), ('revoked_at', 'INTEGER'),
    ):
        if column not in columns:
            db.execute(f'ALTER TABLE device_compat_enrollments ADD COLUMN {column} {column_type}')
PY

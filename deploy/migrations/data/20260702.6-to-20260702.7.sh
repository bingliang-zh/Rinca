#!/usr/bin/env bash
set -euo pipefail
[[ $# == 6 && $1 == --data-dir && $3 == --from && $4 == 20260702.6 && $5 == --to && $6 == 20260702.7 ]] || exit 2
python3 - "$2/hub.db" <<'PY'
import sqlite3,sys
from pathlib import Path
with sqlite3.connect(Path(sys.argv[1]).resolve().as_uri()+'?mode=rw',uri=True) as db:
    db.execute('BEGIN IMMEDIATE')
    columns={row[1] for row in db.execute('PRAGMA table_info(device_compat_enrollments)')}
    for col,kind in [('control_grant_hash','TEXT'),('control_grant_created_at','INTEGER')]:
        if col not in columns:
            db.execute(f'ALTER TABLE device_compat_enrollments ADD COLUMN {col} {kind}')
PY

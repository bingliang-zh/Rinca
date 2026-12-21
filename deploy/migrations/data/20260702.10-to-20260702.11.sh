#!/usr/bin/env bash
set -euo pipefail
[[ $# == 6 && $1 == --data-dir && $3 == --from && $4 == 20260702.10 && $5 == --to && $6 == 20260702.11 ]] || exit 2
python3 - "$2/hub.db" <<'PY'
import sqlite3, sys
from pathlib import Path

with sqlite3.connect(Path(sys.argv[1]).resolve().as_uri() + '?mode=rw', uri=True) as db:
    db.execute('BEGIN IMMEDIATE')
    # Fixture databases may predate fleet_devices entirely (same allowance as
    # the .8 and .9 steps): no table, nothing to widen.
    tables = {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
    if 'fleet_devices' in tables:
        columns = {row[1] for row in db.execute('PRAGMA table_info(fleet_devices)')}
        if 'removing_at' not in columns:
            db.execute('ALTER TABLE fleet_devices ADD COLUMN removing_at INTEGER')
    assert db.execute('PRAGMA quick_check').fetchone() == ('ok',)
PY

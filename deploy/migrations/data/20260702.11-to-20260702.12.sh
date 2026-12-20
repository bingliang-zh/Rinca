#!/usr/bin/env bash
set -euo pipefail
[[ $# == 6 && $1 == --data-dir && $3 == --from && $4 == 20260702.11 && $5 == --to && $6 == 20260702.12 ]] || exit 2
python3 - "$2/hub.db" <<'PY'
import sqlite3, sys
from pathlib import Path

with sqlite3.connect(Path(sys.argv[1]).resolve().as_uri() + '?mode=rw', uri=True) as db:
    db.execute('BEGIN IMMEDIATE')
    columns = {row[1] for row in db.execute('PRAGMA table_info(fleet_enrollments)')}
    if 'staged_token_hash' not in columns:
        db.execute('ALTER TABLE fleet_enrollments ADD COLUMN staged_token_hash TEXT')
    db.execute('''CREATE UNIQUE INDEX IF NOT EXISTS idx_fleet_staged_token
        ON fleet_enrollments(staged_token_hash) WHERE staged_token_hash IS NOT NULL''')
    assert db.execute('PRAGMA quick_check').fetchone() == ('ok',)
PY

#!/usr/bin/env bash
set -euo pipefail
[[ $# == 6 && $1 == --data-dir && $3 == --from && $4 == 20260702.9 && $5 == --to && $6 == 20260702.10 ]] || exit 2
python3 - "$2/hub.db" <<'PY'
import sqlite3, sys
from pathlib import Path

with sqlite3.connect(Path(sys.argv[1]).resolve().as_uri() + '?mode=rw', uri=True) as db:
    db.execute('BEGIN IMMEDIATE')
    columns = {row[1] for row in db.execute('PRAGMA table_info(engine_enrollments)')}
    for name, kind in [('continuation_token_hash', 'TEXT'), ('tailnet_key_box', 'TEXT'),
                       ('tailnet_key_expires_at', 'INTEGER'), ('tailnet_recovering', 'INTEGER'),
                       ('finalize_token_box', 'TEXT')]:
        if name not in columns:
            db.execute(f'ALTER TABLE engine_enrollments ADD COLUMN {name} {kind}')
    db.execute('''CREATE TABLE IF NOT EXISTS tailnet_node_retirements (
        key_id TEXT PRIMARY KEY, tag TEXT NOT NULL, not_before INTEGER NOT NULL
    )''')
    check = db.execute('PRAGMA quick_check').fetchone()
    assert check == ('ok',), check
PY

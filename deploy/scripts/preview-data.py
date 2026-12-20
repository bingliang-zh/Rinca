"""Verified database snapshots, Fleet migration and allowlisted Preview refresh."""
import argparse
import json
import os
import shutil
import sqlite3
from contextlib import closing
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
SCHEMA = ROOT / 'server/src'
TRUSTED_LAN = '__ai_proxy_hub_trusted_lan__'


def connect(path, mode):
    return sqlite3.connect(Path(path).resolve().as_uri() + '?mode=' + mode, uri=True, timeout=15)


def tables(db):
    return {row[0] for row in db.execute("SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'")}


def checked(db):
    if db.execute('PRAGMA quick_check').fetchall() != [('ok',)]:
        raise ValueError('SQLite snapshot failed quick_check')


def snapshot(source, destination):
    source, destination = Path(source), Path(destination)
    destination.mkdir(mode=0o700)
    try:
        target = destination / 'hub.db'
        with closing(connect(source / 'hub.db', 'ro')) as live, closing(connect(target, 'rwc')) as saved:
            live.backup(saved, pages=256, sleep=0.05)
            checked(saved)
        for file in source.iterdir():
            if file.name in {'hub.db', 'hub.db-wal', 'hub.db-shm', 'hub.db-journal'}:
                continue
            if file.is_dir() and not file.is_symlink():
                shutil.copytree(file, destination / file.name, symlinks=True)
            else:
                shutil.copy2(file, destination / file.name, follow_symlinks=False)
    except BaseException:
        shutil.rmtree(destination)
        raise
    print(f'Verified Preview data backup: {destination}')


def audit(db, policy, label, check_owners=False):
    present = tables(db)
    unknown = sorted(present - policy['tables'].keys())
    if unknown:
        raise ValueError(f'{label} contains unclassified tables: {", ".join(unknown)}')
    if not check_owners:
        return
    for table in (*[t for t in present if t.startswith('fleet_')], 'workspace_state', 'workspace_transaction_clients'):
        if table not in present:
            continue
        if db.execute(f'''SELECT 1 FROM {table} AS state WHERE state.api_key_id != ?
            AND NOT EXISTS (SELECT 1 FROM api_keys WHERE id = state.api_key_id) LIMIT 1''', (TRUSTED_LAN,)).fetchone():
            raise ValueError(f'Preview {table} contains a record without a valid owner; refresh stopped')


def refresh(preview, production, check_only):
    if Path(preview).samefile(production):
        raise ValueError('Preview and Production must use distinct databases')
    policy = json.loads((SCHEMA / 'storage-policy.json').read_text())
    keys = policy['serviceConfigImportKeys']
    with closing(connect(production, 'ro')) as prod, closing(connect(preview, 'ro' if check_only else 'rw')) as dest, dest:
        prod.execute('BEGIN')
        dest.execute('BEGIN' if check_only else 'BEGIN IMMEDIATE')
        audit(prod, policy, 'Production')
        audit(dest, policy, 'Preview', check_owners=True)
        marks = ','.join('?' for _ in keys)
        rows = prod.execute(f'SELECT key, value, updated_at FROM service_config WHERE key IN ({marks})', keys).fetchall()
        if check_only:
            print(f'Preview refresh checks passed; allowlisted source rows: {len(rows)}')
            return
        # No imports from any account, registration, history or operational table.
        dest.execute(f'DELETE FROM service_config WHERE key IN ({marks})', keys)
        dest.executemany('INSERT INTO service_config (key, value, updated_at) VALUES (?, ?, ?)', rows)
        checked(dest)
    print(f'Refreshed {len(rows)} allowlisted service-config rows; instance state retained')


def migrate_fleet(database):
    plan = json.loads((SCHEMA / 'fleet-storage-migration.json').read_text())
    with closing(connect(database, 'rw')) as db, db:
        # executescript commits implicitly, so submit explicit statements individually.
        db.execute('BEGIN IMMEDIATE')
        db.execute(plan['createOrder'])
        if 'workspace_state' in tables(db):
            if db.execute("SELECT 1 FROM workspace_state WHERE name NOT IN ('shell', 'device-order', 'kanban') LIMIT 1").fetchone():
                raise ValueError('Unrecognized legacy workspace surface')
            db.execute('''CREATE TABLE IF NOT EXISTS workspace_transaction_clients (
                api_key_id TEXT NOT NULL, client_id TEXT NOT NULL, sequence INTEGER NOT NULL, payload_hash TEXT,
                PRIMARY KEY (api_key_id, client_id))''')
            if 'payload_hash' not in {r[1] for r in db.execute('PRAGMA table_info(workspace_transaction_clients)')}:
                db.execute('ALTER TABLE workspace_transaction_clients ADD COLUMN payload_hash TEXT')
            for statement in '\n'.join(plan['migrate']).split(';'):
                if statement.strip():
                    db.execute(statement)
        if 'workspace_transaction_clients' in tables(db):
            if not db.execute('SELECT 1 FROM workspace_transaction_clients LIMIT 1').fetchone():
                db.execute('DROP TABLE workspace_transaction_clients')
            else:
                print('Legacy cursor table retained: some cursors have no matching shell')
        checked(db)


def migrate_compat(database):
    with closing(connect(database, 'rw')) as db, db:
        db.execute('BEGIN IMMEDIATE')
        has_legacy_rows = 'device_compat_enrollments' in tables(db)
        db.execute('''CREATE TABLE IF NOT EXISTS device_compat_enrollments (
            id TEXT PRIMARY KEY, token_hash TEXT NOT NULL UNIQUE, name_hint TEXT NOT NULL DEFAULT '',
            created_at INTEGER NOT NULL, used_at INTEGER, device_id TEXT)''')
        # Early compat previews keyed endpoints by hostname. Only the latest
        # successful enrollment for each name owns that single overwritten row.
        if has_legacy_rows:
            db.execute('''WITH owners AS (
            SELECT e.id, f.name, ROW_NUMBER() OVER (PARTITION BY f.name ORDER BY e.used_at DESC, e.rowid DESC) AS n
            FROM device_compat_enrollments e JOIN fleet_devices f ON e.device_id = f.id
            WHERE e.used_at IS NOT NULL AND f.api_key_id = ?
        )
        UPDATE self_host_endpoints AS target SET id = 'device-compat:' || owner.id
        FROM owners AS owner WHERE owner.n = 1 AND target.id = 'device-compat:' || owner.name
          AND NOT EXISTS (SELECT 1 FROM self_host_endpoints WHERE id = 'device-compat:' || owner.id)''', (TRUSTED_LAN,))
        checked(db)


def migrate_compat_profile(database):
    with closing(connect(database, 'rw')) as db, db:
        db.execute('BEGIN IMMEDIATE')
        if 'device_profile' not in {row[1] for row in db.execute('PRAGMA table_info(device_compat_enrollments)')}:
            db.execute('ALTER TABLE device_compat_enrollments ADD COLUMN device_profile TEXT')
        checked(db)


def migrate_compat_registration(database):
    with closing(connect(database, 'rw')) as db, db:
        db.execute('BEGIN IMMEDIATE')
        columns = {row[1] for row in db.execute('PRAGMA table_info(device_compat_enrollments)')}
        if 'device_name' not in columns:
            db.execute('ALTER TABLE device_compat_enrollments ADD COLUMN device_name TEXT')
            # fleet_devices is created lazily by the Hub schema; a database
            # that never served fleet traffic has no names to copy yet, and
            # enrollments from such a database pick their name up on the next
            # device registration instead.
            if 'fleet_devices' in tables(db):
                db.execute('''UPDATE device_compat_enrollments SET device_name = (
                    SELECT name FROM fleet_devices WHERE fleet_devices.id = device_compat_enrollments.device_id
                ) WHERE device_id IS NOT NULL''')
        if 'registration_token_hash' not in columns:
            db.execute('ALTER TABLE device_compat_enrollments ADD COLUMN registration_token_hash TEXT')
        if 'tailnet_key_id' not in columns:
            db.execute('ALTER TABLE device_compat_enrollments ADD COLUMN tailnet_key_id TEXT')
        db.execute('''CREATE UNIQUE INDEX IF NOT EXISTS idx_device_compat_registration_token
            ON device_compat_enrollments(registration_token_hash) WHERE registration_token_hash IS NOT NULL''')
        checked(db)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('operation', choices=['snapshot', 'check', 'refresh', 'migrate-fleet', 'migrate-compat',
                                             'migrate-compat-profile', 'migrate-compat-registration'])
    parser.add_argument('source')
    parser.add_argument('destination', nargs='?')
    args = parser.parse_args()
    os.umask(0o077)
    if args.operation == 'snapshot' and args.destination:
        snapshot(args.source, args.destination)
    elif args.operation in {'check', 'refresh'} and args.destination:
        refresh(args.source, args.destination, args.operation == 'check')
    elif args.operation == 'migrate-fleet' and args.destination is None:
        migrate_fleet(args.source)
    elif args.operation == 'migrate-compat' and args.destination is None:
        migrate_compat(args.source)
    elif args.operation == 'migrate-compat-profile' and args.destination is None:
        migrate_compat_profile(args.source)
    elif args.operation == 'migrate-compat-registration' and args.destination is None:
        migrate_compat_registration(args.source)
    else:
        parser.error('Incorrect number of paths')


if __name__ == '__main__':
    main()

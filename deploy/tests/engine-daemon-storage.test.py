"""Verify deployment migration and real Preview refresh preserve local enrollment."""
import sqlite3
import subprocess
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
MIGRATIONS = ROOT / 'deploy/migrations/data'
PREVIEW_DATA = ROOT / 'deploy/scripts/preview-data.py'


def migrate(directory, before='20260702.2', after='20260702.3'):
    script = MIGRATIONS / f'{before}-to-{after}.sh'
    subprocess.run([script, '--data-dir', directory, '--from', before, '--to', after], check=True)


def create_instance(path, value):
    with sqlite3.connect(path) as db:
        db.executescript('''
          CREATE TABLE service_config (key TEXT PRIMARY KEY, value TEXT, updated_at INTEGER);
          CREATE TABLE api_keys (id TEXT PRIMARY KEY);
          CREATE TABLE fleet_devices (id TEXT PRIMARY KEY, api_key_id TEXT, name TEXT);
          CREATE TABLE self_host_endpoints (id TEXT PRIMARY KEY, api_key TEXT);
        ''')
        db.execute('INSERT INTO service_config VALUES (?, ?, 1)', ('test-key', value))


with tempfile.TemporaryDirectory() as directory:
    root = Path(directory)
    preview = root / 'preview'
    preview.mkdir()
    live = root / 'production.db'
    local = preview / 'hub.db'
    create_instance(live, 'production')
    create_instance(local, 'preview')
    migrate(preview)
    with sqlite3.connect(local) as db:
        db.executescript('''
          INSERT INTO fleet_devices VALUES ('dev-old', '__ai_proxy_hub_trusted_lan__', 'rebecca');
          INSERT INTO fleet_devices VALUES ('dev-new', '__ai_proxy_hub_trusted_lan__', 'rebecca');
          INSERT INTO device_compat_enrollments VALUES ('older', 'hash1', '', 1, 1, 'dev-old');
          INSERT INTO device_compat_enrollments VALUES ('latest', 'hash2', '', 1, 2, 'dev-new');
          INSERT INTO self_host_endpoints VALUES ('device-compat:rebecca', 'preview-secret');
        ''')
    migrate(preview)
    migrate(preview, '20260702.3', '20260702.4')
    with sqlite3.connect(local) as db:
        assert db.execute('SELECT device_profile FROM device_compat_enrollments').fetchall() == [(None,), (None,)]
        db.execute("UPDATE device_compat_enrollments SET device_profile = 'spark' WHERE id = 'latest'")
    migrate(preview, '20260702.3', '20260702.4')
    migrate(preview, '20260702.4', '20260702.5')
    with sqlite3.connect(local) as db:
        assert db.execute('SELECT device_name, registration_token_hash FROM device_compat_enrollments').fetchall() == [
            ('rebecca', None), ('rebecca', None),
        ]
        db.execute('''INSERT INTO device_compat_enrollments
            (id, token_hash, created_at, used_at, device_name, device_profile, registration_token_hash)
            VALUES ('direct', 'install-hash', 3, 4, 'Direct Hub device', 'rebecca', 'registration-hash')''')
    migrate(preview, '20260702.4', '20260702.5')
    migrate(preview, '20260702.5', '20260702.6')
    with sqlite3.connect(local) as db:
        assert db.execute('SELECT monitor_token, control_token, hardware_origin, hardware_hub_id FROM device_compat_enrollments').fetchall() == [(None, None, None, None)] * 3
        db.execute("UPDATE device_compat_enrollments SET monitor_token = 'monitor', control_token = 'control', hardware_origin = 'http://100.64.0.9:8192', hardware_hub_id = 'hub-instance' WHERE id = 'direct'")
    migrate(preview, '20260702.5', '20260702.6')
    with sqlite3.connect(local) as db:
        assert db.execute("SELECT monitor_token, control_token, hardware_origin, hardware_hub_id FROM device_compat_enrollments WHERE id = 'direct'").fetchone() == ('monitor', 'control', 'http://100.64.0.9:8192', 'hub-instance')
    migrate(preview, '20260702.6', '20260702.7')
    # Spec 63 hard cut: 20260702.8 drops every legacy enrollment row and the
    # identity-keyed endpoints; devices re-enroll, so only Fleet-side rows
    # survive. The final shape must satisfy the storage policy audit.
    migrate(preview, '20260702.7', '20260702.8')
    subprocess.run(['python3', PREVIEW_DATA, 'refresh', local, live], check=True)
    with sqlite3.connect(local) as db:
        assert not db.execute("SELECT 1 FROM sqlite_master WHERE name = 'device_compat_enrollments'").fetchone()
        assert db.execute('SELECT COUNT(*) FROM engine_enrollments').fetchone() == (0,)
        assert db.execute('SELECT COUNT(*) FROM fleet_enrollments').fetchone() == (0,)
        assert db.execute('SELECT id FROM fleet_devices ORDER BY id').fetchall() == [('dev-new',), ('dev-old',)]
        assert db.execute('SELECT * FROM self_host_endpoints').fetchall() == []
    with sqlite3.connect(live) as db:
        assert not db.execute("SELECT 1 FROM sqlite_master WHERE name = 'device_compat_enrollments'").fetchone()

print('engine-daemon storage migration and Preview refresh passed')

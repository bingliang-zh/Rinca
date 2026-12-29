import io
import sqlite3
import tempfile
import unittest
from contextlib import redirect_stdout
from importlib.util import module_from_spec, spec_from_file_location
from pathlib import Path

SCRIPT = Path(__file__).resolve().parents[1] / 'scripts' / 'sync-preview-api-key-hashes.py'
SPEC = spec_from_file_location('sync_preview_api_key_hashes', SCRIPT)
MODULE = module_from_spec(SPEC)
assert SPEC and SPEC.loader
SPEC.loader.exec_module(MODULE)

SCHEMA = '''
CREATE TABLE api_keys (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
  key_prefix TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_used_at INTEGER,
  enabled INTEGER NOT NULL DEFAULT 1
);
CREATE TABLE api_key_providers (
  api_key_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (api_key_id, provider_id),
  FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
);
CREATE TABLE api_key_extra_providers (
  api_key_id TEXT NOT NULL,
  provider_id TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 1,
  PRIMARY KEY (api_key_id, provider_id),
  FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
);
CREATE TABLE api_key_capabilities (
  api_key_id TEXT NOT NULL,
  capability TEXT NOT NULL,
  enabled INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (api_key_id, capability),
  FOREIGN KEY (api_key_id) REFERENCES api_keys(id) ON DELETE CASCADE
);
CREATE TABLE fleet_devices (
  id TEXT PRIMARY KEY,
  api_key_id TEXT NOT NULL
);
'''


def init_db(path: Path) -> sqlite3.Connection:
    con = sqlite3.connect(path)
    con.executescript(SCHEMA)
    return con


class SyncPreviewApiKeyHashesTests(unittest.TestCase):
    def test_sync_copies_user_hashes_preserves_preview_keys_and_is_idempotent(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            prod_db = root / 'prod.db'
            preview_db = root / 'preview.db'
            backup_dir = root / 'backup'

            with init_db(prod_db) as prod:
                prod.execute(
                    "INSERT INTO api_keys VALUES ('k-prod-1', 'alice', 'hash_secret_alice', 'cpx_aaaa', 100, 999, 1)"
                )
                prod.execute(
                    "INSERT INTO api_keys VALUES ('__ai_proxy_hub_trusted_lan__', 'lan', 'hash_lan', 'cpx_0000', 1, NULL, 1)"
                )
                prod.execute("INSERT INTO api_key_providers VALUES ('k-prod-1', 'copilot', 1)")
                prod.execute("INSERT INTO api_key_extra_providers VALUES ('k-prod-1', 'comfyui', 1)")
                prod.execute("INSERT INTO api_key_capabilities VALUES ('k-prod-1', 'comfyui.models.manage', 1, 200)")

            with init_db(preview_db) as prev:
                prev.execute(
                    "INSERT INTO api_keys VALUES ('k-prev-only', 'preview-bot', 'hash_prev_only', 'cpx_bbbb', 50, 777, 1)"
                )
                prev.execute("INSERT INTO fleet_devices VALUES ('dev-1', 'k-prev-only')")

            # Dry-run leaves Preview untouched and never prints secret hash
            buf = io.StringIO()
            with redirect_stdout(buf):
                counts = MODULE.sync_api_key_hashes(prod_db, preview_db, dry_run=True, backup_dir=backup_dir)
            self.assertEqual(counts, {'inserted': 1, 'updated': 0, 'unchanged': 0, 'preserved_preview_only': 1})
            self.assertNotIn('hash_secret_alice', buf.getvalue())
            self.assertFalse(backup_dir.exists())

            # Real run with backup
            buf = io.StringIO()
            with redirect_stdout(buf):
                counts = MODULE.sync_api_key_hashes(prod_db, preview_db, dry_run=False, backup_dir=backup_dir)
            self.assertEqual(counts, {'inserted': 1, 'updated': 0, 'unchanged': 0, 'preserved_preview_only': 1})
            self.assertNotIn('hash_secret_alice', buf.getvalue())
            self.assertTrue((backup_dir / 'preview.db').is_file())

            with sqlite3.connect(preview_db) as prev:
                rows = prev.execute('SELECT id, name, key_hash, last_used_at, enabled FROM api_keys ORDER BY id').fetchall()
                self.assertEqual(
                    rows,
                    [
                        ('k-prev-only', 'preview-bot', 'hash_prev_only', 777, 1),
                        ('k-prod-1', 'alice', 'hash_secret_alice', None, 1),
                    ],
                )
                self.assertEqual(
                    prev.execute("SELECT provider_id, enabled FROM api_key_providers WHERE api_key_id = 'k-prod-1'").fetchall(),
                    [('copilot', 1)],
                )
                self.assertEqual(
                    prev.execute("SELECT provider_id, enabled FROM api_key_extra_providers WHERE api_key_id = 'k-prod-1'").fetchall(),
                    [('comfyui', 1)],
                )
                self.assertEqual(
                    prev.execute("SELECT capability, enabled, updated_at FROM api_key_capabilities WHERE api_key_id = 'k-prod-1'").fetchall(),
                    [('comfyui.models.manage', 1, 200)],
                )

            # Second run is a no-op
            with redirect_stdout(io.StringIO()):
                counts2 = MODULE.sync_api_key_hashes(prod_db, preview_db, dry_run=False)
            self.assertEqual(counts2, {'inserted': 0, 'updated': 0, 'unchanged': 1, 'preserved_preview_only': 1})

            # Updating Prod key updates Preview while keeping Preview's last_used_at
            with sqlite3.connect(preview_db) as prev:
                prev.execute("UPDATE api_keys SET last_used_at = 12345 WHERE id = 'k-prod-1'")
            with sqlite3.connect(prod_db) as prod:
                prod.execute("UPDATE api_keys SET name = 'alice-renamed', enabled = 0 WHERE id = 'k-prod-1'")
            with redirect_stdout(io.StringIO()):
                counts3 = MODULE.sync_api_key_hashes(prod_db, preview_db, dry_run=False)
            self.assertEqual(counts3, {'inserted': 0, 'updated': 1, 'unchanged': 0, 'preserved_preview_only': 1})
            with sqlite3.connect(preview_db) as prev:
                self.assertEqual(
                    prev.execute("SELECT name, enabled, last_used_at FROM api_keys WHERE id = 'k-prod-1'").fetchone(),
                    ('alice-renamed', 0, 12345),
                )

    def test_refuses_same_file_and_hash_collision(self):
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            prod_db = root / 'prod.db'
            preview_db = root / 'preview.db'
            with init_db(prod_db) as prod:
                prod.execute(
                    "INSERT INTO api_keys VALUES ('k-prod', 'alice', 'collision_secret_hash', 'cpx_1111', 1, NULL, 1)"
                )
            with init_db(preview_db) as prev:
                prev.execute(
                    "INSERT INTO api_keys VALUES ('k-different', 'other', 'collision_secret_hash', 'cpx_1111', 1, NULL, 1)"
                )

            with self.assertRaisesRegex(ValueError, 'distinct databases'):
                MODULE.sync_api_key_hashes(prod_db, prod_db)

            with self.assertRaises(ValueError) as ctx:
                MODULE.sync_api_key_hashes(prod_db, preview_db)
            self.assertIn('Hash collision', str(ctx.exception))
            self.assertNotIn('collision_secret_hash', str(ctx.exception))


if __name__ == '__main__':
    unittest.main()

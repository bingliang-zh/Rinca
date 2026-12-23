"""Focused regression for exact-host Matrix proxy configuration ownership."""
import importlib.util
from pathlib import Path
import unittest

DEPLOY = Path(__file__).resolve().parents[1]
spec = importlib.util.spec_from_file_location('matrix_caddy', DEPLOY / 'scripts/configure-matrix-caddy.py')
module = importlib.util.module_from_spec(spec)
spec.loader.exec_module(module)


class MatrixCaddyTest(unittest.TestCase):
    def test_replaces_only_exact_ai_hosts_and_is_idempotent(self):
        wildcard = '*.private.example.invalid {\n tls internal\n reverse_proxy old:4000 {\n header_up Connection ""\n }\n}\n'
        other = 'http://jelly.private.example.invalid {\n reverse_proxy jellyfin:8096\n}\n'
        legacy = 'http://ai.private.example.invalid {\n reverse_proxy old:4000 {\n header_up Connection ""\n }\n}\n'
        template = (DEPLOY / 'caddy/Caddyfile.matrix.example').read_text()
        host = 'ai.private.example.invalid'
        updated = module.matrix_config(wildcard + legacy + other, template, host)
        self.assertIn(f'http://{host}', updated)
        self.assertNotIn('ai.matrix.example.invalid', updated)
        self.assertIn(wildcard, updated)
        self.assertIn(other, updated)
        self.assertNotIn(legacy, updated)
        self.assertIn('reverse_proxy @websocket', updated)
        self.assertEqual(module.matrix_config(updated, template, host), updated)

    def test_unbalanced_or_duplicate_managed_markers_fail_closed(self):
        for current in (module.BEGIN, module.BEGIN + module.BEGIN + module.END):
            with self.assertRaises(ValueError):
                module.matrix_config(current, '', 'ai.private.example.invalid')


if __name__ == '__main__':
    unittest.main()

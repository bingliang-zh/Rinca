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
        wildcard = '*.matrix.local.com {\n tls internal\n reverse_proxy old:4000 {\n header_up Connection ""\n }\n}\n'
        other = 'http://jelly.matrix.local.com {\n reverse_proxy jellyfin:8096\n}\n'
        legacy = 'http://ai.matrix.local.com {\n reverse_proxy old:4000 {\n header_up Connection ""\n }\n}\n'
        template = (DEPLOY / 'caddy/Caddyfile.matrix.example').read_text()
        updated = module.matrix_config(wildcard + legacy + other, template)
        self.assertIn(wildcard, updated)
        self.assertIn(other, updated)
        self.assertNotIn(legacy, updated)
        self.assertIn('reverse_proxy @websocket', updated)
        self.assertEqual(module.matrix_config(updated, template), updated)

    def test_unbalanced_or_duplicate_managed_markers_fail_closed(self):
        for current in (module.BEGIN, module.BEGIN + module.BEGIN + module.END):
            with self.assertRaises(ValueError):
                module.matrix_config(current, '')


if __name__ == '__main__':
    unittest.main()

import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
sys.dont_write_bytecode = True
import preview_artifacts as artifacts


class PreviewArtifactTest(unittest.TestCase):
    def test_only_exact_verified_payload_can_be_staged(self):
        identity = ('a' * 40, '0.19.0-preview.20261223.4ccfae1e', 'searxng-runtime')
        digest = 'sha256:' + 'b' * 64
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            for name in artifacts.INSTALLERS:
                (root / name).write_bytes(name.encode())
            artifacts.pack(root, *identity, digest, digest)
            manifest = root / 'manifest.json'
            original = json.loads(manifest.read_text())
            for key, value in [('revision', 'c' * 40), ('version', '0.18.0'),
                               ('target', 'runtime'), ('hub', 'latest'), ('pi', 'other/repo:tag')]:
                manifest.write_text(json.dumps({**original, key: value}))
                with self.assertRaises(ValueError):
                    artifacts.verify(root, *identity)
            manifest.write_text(json.dumps(original))
            self.assertEqual(artifacts.verify(root, *identity), (digest, digest))
            self.assertEqual(len((root / 'SHA256SUMS').read_text().splitlines()), 6)
            (root / 'hub-engine-daemon-windows-arm64.exe.gz').write_bytes(b'corrupt')
            with self.assertRaises(ValueError):
                artifacts.verify(root, *identity)

    def test_only_the_live_attempt_can_supply_the_oci_digest(self):
        digest = '1' * 64
        receipt = dict(name='preview-bundle-2-' + digest, expired=False)
        self.assertEqual(artifacts.bundle_digest([receipt], 2), 'sha256:' + digest)
        self.assertIsNone(artifacts.bundle_digest([receipt], 1))
        self.assertIsNone(artifacts.bundle_digest([{**receipt, 'expired': True}], 2))
        with self.assertRaises(ValueError):
            artifacts.bundle_digest([receipt, receipt], 2)

    def test_non_main_or_pr_artifact_is_not_a_deployment(self):
        run = dict(event='workflow_dispatch', head_branch='main', path='.github/workflows/build.yml',
                   conclusion='success', display_title='expected')
        self.assertTrue(artifacts.matches(run, 'expected'))
        for key, value in [('event', 'pull_request'), ('path', 'ci.yml'), ('conclusion', 'failure'),
                           ('head_branch', 'feature'), ('display_title', 'other')]:
            self.assertFalse(artifacts.matches({**run, key: value}, 'expected'))


if __name__ == '__main__':
    unittest.main()

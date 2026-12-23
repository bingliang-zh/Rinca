import gzip
import io
from pathlib import Path
import sys
import tarfile
import tempfile
import unittest

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / 'scripts'))
sys.dont_write_bytecode = True
from publication_scan import Policy


class PublicationTest(unittest.TestCase):
    def test_policy_must_exist_and_never_echo_the_match(self):
        with self.assertRaises(ValueError):
            Policy('  \n')
        policy = Policy('private.example.invalid\n192.0.2.7')
        for value in (b'PRIVATE.example.invalid', b'/Users/operator/Projects/private', b'192.0.2.7',
                      b'ghp_' + b'a' * 36, b'\n-----BEGIN OPENSSH PRIVATE KEY-----\n' + b'B' * 80):
            with self.assertRaises(ValueError) as failed:
                policy.scan(io.BytesIO(b'x' * (1024 * 1024 - 5) + value))
            self.assertNotIn(value.decode(), str(failed.exception))

    def test_inspects_each_layer_and_compressed_installer(self):
        policy = Policy('private.example.invalid')
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            private = b'https://private.example.invalid'
            with tarfile.open(root / 'layer', 'w:gz') as layer:
                item = tarfile.TarInfo('app/removed.js')
                item.size = len(private)
                layer.addfile(item, io.BytesIO(private))
                layer.addfile(tarfile.TarInfo('app/.wh.removed.js'))
            with self.assertRaises(ValueError):
                policy.layer(root / 'layer')
            (root / 'installer.gz').write_bytes(gzip.compress(private))
            with self.assertRaises(ValueError):
                policy.bundle(root)


if __name__ == '__main__':
    unittest.main()

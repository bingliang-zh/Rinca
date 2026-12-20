"""Opt-in real Docker regression for ownership-safe stopped-instance archives."""
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile
import unittest
from uuid import uuid4


IMAGE = os.environ.get('HUB_MATRIX_BACKUP_TEST_IMAGE')
SCRIPT = Path(__file__).resolve().parents[1] / 'scripts/deploy-matrix-local.sh'


def docker(*args, **kwargs):
    return subprocess.run(['docker', *args], check=True, text=True,
                          capture_output=True, timeout=120, **kwargs)


@unittest.skipUnless(IMAGE, 'Set HUB_MATRIX_BACKUP_TEST_IMAGE for real Docker backup checks')
class MatrixBackupTest(unittest.TestCase):
    def test_preserves_private_data_without_granting_host_read_access(self):
        function = re.search(r'(?ms)^matrix_backup_archive\(\) \{\n.*?^\}', SCRIPT.read_text())
        self.assertIsNotNone(function, 'Matrix must use the maintained ownership-safe archive function')
        volume = 'hub-matrix-backup-test-' + uuid4().hex
        docker('volume', 'create', volume)
        try:
            mount = f'type=volume,src={volume},dst=/source'
            docker('run', '--rm', '--network', 'none', '--user', '0:0',
                   '--mount', mount, '--entrypoint', 'sh', IMAGE, '-c',
                   'mkdir -p /source/server/data/dist /source/server/data/node_modules /source/node_modules; '
                   'printf synthetic-private-backup-proof > /source/server/data/private.txt; '
                   'printf retained-data > /source/server/data/dist/keep; '
                   'printf retained-data > /source/server/data/node_modules/keep; '
                   'printf synthetic-config > /source/.env; '
                   'printf excluded > /source/node_modules/ignored; '
                   'ln -s /etc/shadow /source/outward; '
                   'chown -R 12345:12345 /source/server; '
                   'chmod 700 /source/server/data; chmod 600 /source/server/data/private.txt')
            denied = subprocess.run(
                ['docker', 'run', '--rm', '--network', 'none', '--user', '65534:65534',
                 '--mount', mount + ',readonly', '--entrypoint', 'tar', IMAGE,
                 '-cf', '-', '-C', '/source', '.'],
                stdout=subprocess.DEVNULL, stderr=subprocess.PIPE, timeout=120)
            self.assertNotEqual(denied.returncode, 0, 'The fixture must reproduce host-user read denial')
            source = docker('volume', 'inspect', '--format', '{{.Mountpoint}}', volume).stdout.strip()
            with tempfile.TemporaryDirectory() as temp:
                archive = Path(temp) / 'service.tar.gz'
                result = subprocess.run(
                    ['bash', '-c', function.group() + '\nmatrix_backup_archive "$1" "$2" "$3"',
                     'matrix-backup-test', source, IMAGE, str(archive)],
                    capture_output=True, text=True, timeout=120)
                self.assertEqual(result.returncode, 0, result.stderr)
                with tarfile.open(archive) as saved:
                    private = saved.getmember('./server/data/private.txt')
                    self.assertEqual(saved.extractfile(private).read(), b'synthetic-private-backup-proof')
                    self.assertEqual((private.uid, private.mode), (12345, 0o600))
                    self.assertEqual(saved.extractfile('./.env').read(), b'synthetic-config')
                    self.assertNotIn('./node_modules/ignored', saved.getnames())
                    for name in ('dist', 'node_modules'):
                        self.assertEqual(saved.extractfile(f'./server/data/{name}/keep').read(), b'retained-data')
                    self.assertTrue(saved.getmember('./outward').issym())
                self.assertEqual(archive.stat().st_uid, os.getuid())
                self.assertEqual(archive.stat().st_mode & 0o077, 0)
            permissions = docker('run', '--rm', '--network', 'none', '--user', '0:0',
                                 '--mount', mount + ',readonly', '--entrypoint', 'stat', IMAGE,
                                 '-c', '%u:%a', '/source/server/data/private.txt').stdout.strip()
            self.assertEqual(permissions, '12345:600', 'Backing up must not relax source permissions')
        finally:
            docker('volume', 'rm', volume)


if __name__ == '__main__':
    unittest.main()

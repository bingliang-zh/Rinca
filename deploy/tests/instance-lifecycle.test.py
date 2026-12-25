import importlib.util
import json
import os
from pathlib import Path
import sqlite3
import subprocess
import tempfile
import unittest
from unittest.mock import patch
from uuid import uuid4

spec = importlib.util.spec_from_file_location('lifecycle', Path(__file__).resolve().parents[1] / 'scripts/instance_lifecycle.py')
lifecycle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lifecycle)


class LifecycleTest(unittest.TestCase):
    def test_backup_includes_committed_wal_without_stopping_writer(self):
        with tempfile.TemporaryDirectory() as root:
            db = Path(root) / 'db.sqlite'
            copy = Path(root) / 'snapshot.sqlite'
            writer = sqlite3.connect(db)
            writer.execute('PRAGMA journal_mode=WAL')
            writer.execute('CREATE TABLE nodes(id INTEGER)')
            writer.execute('INSERT INTO nodes VALUES (7)')
            writer.commit()
            lifecycle.snapshot(db, copy)
            writer.execute('INSERT INTO nodes VALUES (9)')
            writer.commit()
            writer.close()
            with sqlite3.connect(copy) as saved:
                self.assertEqual(saved.execute('SELECT * FROM nodes').fetchall(), [(7,)])
            with self.assertRaises(FileExistsError):
                lifecycle.snapshot(db, copy)

    def test_clean_install_archives_the_owned_network_and_retains_only_admin_login(self):
        with tempfile.TemporaryDirectory() as root:
            previous = Path.cwd()
            self.addCleanup(os.chdir, previous)
            os.chdir(root)
            backup = Path('backup')
            backup.mkdir()
            for path in ['server/data', '.runtime/engine-headscale', 'headscale/data', 'headscale/config']:
                Path(path).mkdir(parents=True)
            credentials = Path('server/data/credentials.json')
            credentials.write_text(json.dumps(dict(adminUsername='user', adminPasswordHash='fixture', githubToken='unused')))
            Path('headscale/data/db.sqlite').write_text('old')
            Path('headscale/config/config.yaml').write_text('fixed origin')
            lifecycle.reset(backup, True)
            self.assertEqual(Path('headscale/config/config.yaml').read_text(), 'fixed origin')
            self.assertFalse(Path('headscale/data/db.sqlite').exists())
            self.assertEqual((backup / 'previous-state/headscale/data/db.sqlite').read_text(), 'old')
            self.assertEqual(json.loads(credentials.read_text()), dict(adminUsername='user', adminPasswordHash='fixture', sessionEpoch=1))
            os.chdir(previous)

    def test_ownership_guard_rejects_a_different_headscale(self):
        mounts = [{'Type': 'bind', 'Source': '/other/data', 'Destination': '/var/lib/headscale'}]
        with patch.object(lifecycle, 'docker', return_value=json.dumps(mounts)):
            with self.assertRaisesRegex(ValueError, 'dedicated'):
                lifecycle.owned_storage('fixture')

    def test_empty_or_linked_ingress_state_stops_upgrade(self):
        with tempfile.TemporaryDirectory() as root:
            engine = Path(root)
            state = engine / 'hub-ingress-state'
            state.mkdir()
            identity = engine / 'hub-instance-id'
            identity.write_text('12345678-1234-4321-8321-123456789012')
            login = state / 'tailscaled.state'
            with patch.object(lifecycle, 'ENGINE', engine), patch.object(lifecycle, 'INGRESS', state):
                login.touch()
                with self.assertRaises(ValueError):
                    lifecycle.local_identity()
                login.unlink()
                login.symlink_to(identity)
                with self.assertRaises(ValueError):
                    lifecycle.local_identity()

    def test_rotation_retains_old_node_until_new_state_is_durable(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(tmp.name)
        backup = Path.cwd() / 'demo-backups' / 'operation'
        backup.mkdir(parents=True)
        (backup / 'members.txt').write_text('./.env\n')
        (backup / 'service.tar.gz').write_text('archive')
        project = Path.cwd() / 'demo'
        project.mkdir()
        os.chdir(project)
        lifecycle.RUNTIME.mkdir(parents=True)
        Path('.runtime/deploy-project').write_text('demo')
        Path('.env').write_text('HUB_HEADSCALE_USER_ID=1\nHUB_DEVICE_LISTEN_PORT=4100\n')
        lifecycle.INGRESS.mkdir(parents=True)
        (lifecycle.ENGINE / 'hub-instance-id').write_text('12345678-1234-4321-8321-123456789012')
        login = lifecycle.INGRESS / 'tailscaled.state'
        login.write_text('previous')
        old = dict(id=7, machine_key='old', name=lifecycle.local_identity(), online=True,
                   tags=['tag:hub'], ip_addresses=['100.64.0.4'])
        with patch.object(lifecycle, 'owned_storage', return_value='demo-headscale'), \
             patch.object(lifecycle, 'nodes', return_value=[old]), \
             patch.object(lifecycle, 'admission'), patch.object(lifecycle, 'docker') as docker, \
             patch.object(lifecycle, 'wait_online', side_effect=ValueError('offline')):
            lifecycle.run('preflight', 'demo', backup)
            with self.assertRaisesRegex(ValueError, 'offline'):
                lifecycle.run('rotate', 'demo', backup)
            self.assertEqual(login.read_text(), 'previous')
            self.assertEqual(docker.call_args.args, ('start', 'demo'))
            self.assertFalse(any('delete' in call.args for call in docker.call_args_list))

        new = dict(old, id=9, machine_key='new', ip_addresses=['100.64.0.5'])
        inventory = [dict(old, online=False), new]
        for durable in (False, True):
            with self.subTest(durable=durable):
                deleted = []

                def command(*args):
                    if args == ('start', 'demo') and durable and not login.exists():
                        login.parent.mkdir()
                        login.write_text('replacement')
                    if args[0] == 'inspect':
                        return 'healthy'
                    if 'delete' in args:
                        deleted.append(args)
                        inventory.pop(0)

                with patch.object(lifecycle, 'owned_storage', return_value='demo-headscale'), \
                     patch.object(lifecycle, 'nodes', return_value=inventory), \
                     patch.object(lifecycle, 'admission'), patch.object(lifecycle, 'docker', side_effect=command):
                    if durable:
                        lifecycle.run('rotate', 'demo', backup)
                        self.assertEqual(deleted, [('exec', 'demo-headscale', 'headscale', 'nodes', 'delete', '-i', '7', '--force')])
                        self.assertEqual(login.read_text(), 'replacement')
                    else:
                        with self.assertRaisesRegex(ValueError, 'restore the existing'):
                            lifecycle.run('rotate', 'demo', backup)
                        self.assertEqual(deleted, [])
                        self.assertEqual(login.read_text(), 'previous')

    @unittest.skipUnless(os.getenv('HUB_LOCAL_BACKUP_TEST_IMAGE'), 'requires the local Docker lab')
    def test_fresh_managed_bootstrap_with_real_headscale(self):
        image = 'headscale/headscale:0.29.7'
        if subprocess.run(['docker', 'image', 'inspect', image], capture_output=True).returncode:
            self.skipTest('Headscale lab image not present')
        fixture = Path(__file__).resolve().parents[2] / 'e2e/devices/engine-auth-on.test.sh'
        config = fixture.read_text().split('config.yaml" <<\'YAML\'\n', 1)[1].split('\nYAML\n', 1)[0]
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.addCleanup(os.chdir, Path.cwd())
        os.chdir(tmp.name)
        project = 'lifecycle-' + uuid4().hex[:12]
        owner = project + '-headscale'
        backup = Path.cwd() / (project + '-backups') / 'operation'
        backup.mkdir(parents=True)
        (backup / 'members.txt').write_text('./.env\n')
        Path(project).mkdir()
        os.chdir(project)
        Path('headscale/config').mkdir(parents=True)
        Path('headscale/config/config.yaml').write_text('\n'.join(line for line in config.splitlines() if not line.startswith('tls_')) + '\n')
        Path('.env').write_text('HUB_HEADSCALE_USER_ID=23\nHUB_HEADSCALE_HUB_TAG=tag:preview-hub\n')
        lifecycle.RUNTIME.mkdir(parents=True)
        Path('.runtime/deploy-project').write_text(project)
        lifecycle.docker('run', '--rm', '-d', '--network', 'none', '--name', owner, '--tmpfs', '/tmp',
                         '-v', f'{Path.cwd()}/headscale/config:/etc/headscale:ro', image, 'serve')
        self.addCleanup(lifecycle.docker, 'rm', '-f', owner)
        with patch.object(lifecycle, 'owned_storage', return_value=owner):
            lifecycle.run('bootstrap', project, backup)
            self.assertEqual(lifecycle.env()['HUB_HEADSCALE_USER_ID'], '1')
            for path in [lifecycle.RUNTIME / 'management.token', lifecycle.RUNTIME / 'hub-ingress.join-key',
                         lifecycle.ENGINE / 'hub-instance-id']:
                self.assertGreater(path.stat().st_size, 0)
                self.assertEqual(path.stat().st_mode & 0o777, 0o600)
            with self.assertRaisesRegex(ValueError, 'empty dedicated Headscale'):
                lifecycle.run('bootstrap', project, backup)

    def test_replacement_only_retires_the_pinned_offline_hub(self):
        hub = 'compat-fixture'
        old = dict(id=7, machine_key='old', name=hub, online=True, tags=['tag:hub'], ip_addresses=['100.64.0.4'])
        device = dict(old, id=8, machine_key='fleet', tags=['tag:fleet-a'])
        new = dict(old, id=9, machine_key='new', ip_addresses=['100.64.0.5'])
        current = [dict(old, online=False), device, new]
        self.assertEqual(lifecycle.retirement_id(current, old, new, 'tag:hub'), 7)
        for bad in [old, dict(old, online=False, machine_key='changed'), dict(old, online=False, tags=['tag:fleet-a'])]:
            with self.assertRaises(ValueError):
                lifecycle.retirement_id([bad, device, new], old, new, 'tag:hub')
        with self.assertRaises(ValueError):
            lifecycle.retirement_id(current, old, device, 'tag:hub')


if __name__ == '__main__':
    unittest.main()

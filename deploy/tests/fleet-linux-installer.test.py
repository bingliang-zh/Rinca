"""Run the real POSIX connector. No external network or system services."""
import base64
import hashlib
import io
import json
import os
from pathlib import Path
import platform
import shlex
import subprocess
import sys
import tarfile
import tempfile
import unittest
from unittest.mock import patch

REPO = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(REPO / 'tests/platform/linux'))
from terminal import interact

ORIGIN = 'https://hub.test'
TOKEN = 'x' * 43
INSTALLER = REPO / 'hub-fleet-gateway/enroll.sh'
CONNECT = 'bash ' + shlex.quote(str(INSTALLER))
PROGRAM = b'''#!/bin/bash
set -eu
case $1 in
  enroll)
    test -z "${TOKEN+x}" || exit 2
    test "$(cat)" = "$EXPECTED" || exit 2
    if [[ ${REFUSE:-} == 1 ]]; then echo 'Enrollment refused' >&2; exit 1; fi
    echo '{}' > "$HOME/.hub-fleet-gateway/credentials.json" ;;
  unenroll) echo unenrolled >> "$HOME/events" ;;
  *) exit 3 ;;
esac
'''


class Connector(unittest.TestCase):
    def setUp(self):
        self.assertEqual(sys.platform, 'linux')
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.home = Path(temp.name)
        self.root = self.home / '.hub-fleet-gateway'
        self.unit = self.home / '.config/systemd/user/hub-fleet-gateway.service'
        self.bin = self.home / 'bin'
        self.bin.mkdir()
        (self.home / 'runtime/systemd').mkdir(parents=True)
        for name, body in {
            'systemctl': 'echo "$*" >> "$HOME/events"', 'loginctl': ':', 'sudo': 'exit 90',
            'npm': 'case $1 in prefix) echo "$HOME";; view) echo 1.8.0;; *) exit 91;; esac',
            'pi': '''case $1 in
  --version) echo 1.8.0;;
  list) echo "npm:pi-goal-x npm:pi-subagents npm:pi-web-access npm:pi-presence"
        if [[ -f $HOME/pi-installs ]]; then echo 'npm:@davidroman/pi-loop@0.4.0'; fi;;
  install) echo "$2" >> "$HOME/pi-installs";;
  *) exit 92;;
esac''',
            'curl': '''while [[ $1 != -o ]]; do shift; done
case $3 in
  https://hub.test/*/manifest.json*) cp "$HOME/manifest" "$2";;
  https://hub.test/*tar.gz*) cp "$HOME/archive" "$2";;
  *) exit 93;;
esac''',
        }.items():
            file = self.bin / name
            file.write_text('#!/bin/bash\nset -eu\n' + body + '\n')
            file.chmod(0o755)
        env = patch.dict(os.environ, dict(HOME=str(self.home), XDG_RUNTIME_DIR=str(self.home / 'runtime'),
            PATH=f'{self.bin}:{os.environ["PATH"]}', EXPECTED=TOKEN,
            HUB_FLEET_GATEWAY_ORIGIN_B64=base64.b64encode(ORIGIN.encode()).decode(),
            HUB_FLEET_GATEWAY_ENROLLMENT_TOKEN_B64=base64.b64encode(TOKEN.encode()).decode()), clear=True)
        env.start()
        self.addCleanup(env.stop)
        self.release('one')

    def release(self, version):
        arch = {'aarch64':'arm64', 'x86_64':'amd64'}[platform.machine()]
        target = 'linux-' + arch
        self.program = 'bin/hub-fleet-gateway-' + target
        members = {self.program: PROGRAM + b'# ' + version.encode(), 'app/pi-provider.js':
                   b"if (require('node:fs').readFileSync(0,'utf8') !== 'fixture-key') process.exit(1); console.log('Provider configured')"}
        revision = hashlib.sha256()
        archive = self.home / 'archive'
        with tarfile.open(archive, 'w:gz') as tar:
            for name, data in members.items():
                item = tarfile.TarInfo(name)
                item.size, item.mode = len(data), 0o755
                tar.addfile(item, io.BytesIO(data))
                revision.update(name.encode() + b':' + hashlib.sha256(data).digest())
        manifest = dict(version=1, algorithm='sha256-layout-v1', revision=revision.hexdigest(),
            members=[dict(name=k, size=len(v), sha256=hashlib.sha256(v).hexdigest()) for k,v in members.items()],
            archive=dict(download='/downloads/fleet-gateway/hub-fleet-gateway.tar.gz?platform=' + target,
                         members=list(members), sha256=hashlib.sha256(archive.read_bytes()).hexdigest()))
        (self.home / 'manifest').write_text(json.dumps(manifest))

    def prompts(self, cwd='', exa='N'):
        return [('Verified the Gateway release', None), ('[Y/n] ', exa), (f'Pi working directory [{self.home}]: ', cwd)]

    def install(self):
        interact(CONNECT, self.prompts() + [('Using the enrollment token supplied by the Hub.', None),
            ('Configure this Hub for local Pi? [y/N] ', ''), ('Gateway commands:', None)], secrets=[TOKEN])
        self.assertEqual(json.loads((self.root / 'config.json').read_text())['defaultWorkingDirectory'], str(self.home))
        self.assertIn(str(self.root / self.program), self.unit.read_text())
        self.assertNotIn(TOKEN, self.unit.read_text())
        self.assertTrue((self.bin / 'hub-fleet-gateway').is_symlink())

    def test_reenrollment_restarts_the_existing_user_service(self):
        self.install()
        events = self.home / 'events'
        events.write_text('')
        self.install()
        self.assertEqual((self.home / 'pi-installs').read_text().splitlines(), ['npm:@davidroman/pi-loop'])
        self.assertIn('--user enable hub-fleet-gateway.service\n--user restart hub-fleet-gateway.service\n', events.read_text())

    def test_upgrade_rejection_and_uninstall_preserve_user_files(self):
        self.install()
        config = (self.root / 'config.json').read_bytes()
        credentials = (self.root / 'credentials.json').read_bytes()
        session = self.home / '.pi/agent/sessions/demo.jsonl'
        session.parent.mkdir(parents=True, exist_ok=True)
        session.write_text('untouched')
        (self.home / 'events').write_text('')
        self.release('two')
        (self.home / 'archive').write_bytes(b'broken')
        upgrade = CONNECT + ' --upgrade-fleet-gateway'
        interact(upgrade, [('archive digest does not match', None)], exit_code=1)
        self.assertTrue((self.root / self.program).read_bytes().endswith(b'one'))
        self.release('two')
        interact(upgrade, [('Gateway release installed', None)], forbidden=['Pi working directory', '[y/N]'])
        self.assertTrue((self.root / self.program).read_bytes().endswith(b'two'))
        self.assertIn('restart hub-fleet-gateway.service', (self.home / 'events').read_text())
        self.assertEqual((self.root / 'config.json').read_bytes(), config)
        self.assertEqual((self.root / 'credentials.json').read_bytes(), credentials)
        interact(CONNECT + ' --uninstall', [('Gateway directory removed', None)])
        self.assertIn('unenrolled', (self.home / 'events').read_text())
        self.assertFalse(self.unit.exists() or self.root.exists() or (self.bin / 'hub-fleet-gateway').is_symlink())
        self.assertEqual(session.read_text(), 'untouched')
        interact(CONNECT + ' --uninstall', [('Gateway is not installed', None)])

    def test_refused_enrollment_does_not_start_service_and_retry_works(self):
        os.environ['REFUSE'] = '1'
        interact(CONNECT, self.prompts() + [('[y/N] ', 'N'), ('Enrollment refused', None)], exit_code=1)
        self.assertFalse(self.unit.exists())
        del os.environ['REFUSE'], os.environ['HUB_FLEET_GATEWAY_ENROLLMENT_TOKEN_B64']
        os.environ['TOKEN'] = TOKEN
        self.install()

    def test_manual_token_and_optional_provider(self):
        del os.environ['HUB_FLEET_GATEWAY_ENROLLMENT_TOKEN_B64']
        cwd = str(self.home / '带 空格')
        Path(cwd).mkdir()
        steps = self.prompts(cwd, '') + [('joins an auth-off Hub): ', TOKEN), ('[y/N] ', 'Y'),
            ('not the enrollment token): ', 'fixture-key'), ('Provider configured', None), ('Gateway commands:', None)]
        interact(CONNECT, steps, secrets=[TOKEN, 'fixture-key'])
        self.assertEqual(json.loads((self.root / 'config.json').read_text())['defaultWorkingDirectory'], cwd)
        self.assertEqual(json.loads((self.home / '.pi/agent/web-search.json').read_text())['searchProvider'], 'exa')

    def test_launchd_waits_for_bootout_and_retries_transient_bootstrap(self):
        # Exercise the real service functions without changing the host's launchd domain.
        functions = INSTALLER.read_text().split('remove_global_command()')[0]
        subprocess.run(['bash', '-c', functions + '''
uname() { echo Darwin; }
sleep() { :; }
launchctl() {
  case "$1" in
    bootout) retiring=1 ;;
    print) if (( retiring )); then retiring=0; return 0; fi; return 113 ;;
    bootstrap) (( retiring == 0 )) || return 1
               if [[ ! -e $HOME/first ]]; then touch "$HOME/first"; return 5; fi ;;
    kickstart) test -f "$HOME/first" && touch "$HOME/started" ;;
    *) return 1 ;;
  esac
}
register_service /tmp/test-gateway
[[ -f $HOME/started ]]
'''], check=True, timeout=5)

    def test_preflight_and_invalid_cwd(self):
        result = subprocess.run(['bash', str(INSTALLER)], capture_output=True, start_new_session=True)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn(b'interactive terminal', result.stderr)
        self.assertFalse(self.root.exists())
        interact(CONNECT, self.prompts('relative') + [('Working directory must be an absolute path', None)], exit_code=1)
        self.assertFalse(self.unit.exists())


if __name__ == '__main__':
    unittest.main()

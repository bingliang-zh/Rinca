"""Two real user units exposing fixture LLMs, plus a non-LLM worker."""
import filecmp
import json
import re
import shlex
import socket
import subprocess

from scenario import HOME, ORIGIN, run, service, service_pid, wait
from terminal import interact

UNIT = 'hub-engine-daemon.service'
ROOT = HOME / '.rinca/engine'
CONFIG = ROOT / 'engine-services.json'
UNITS = HOME / '.config/systemd/user'
LOG = HOME / 'irl-controls.log'
MODELS = {'a': 'GLM-5.3-Flash-EXL3', 'b': 'DeepSeek-V4.1-Flash-1017'}
PORTS = {'a': 18561, 'b': 18562}
IDS = ['a', 'b', 'worker']
ADMIN = '/admin/api/'
CONTROL = ADMIN + 'hardware/control'
ENROLL = ADMIN + 'engine/enrollments'
API = '/api/self-host/v1/'


def unit(key):
    return 'rinca-test-' + key + '.service'


def write_config(name=None):
    config = {'version': 1, 'services': []}
    if name:
        config['deviceName'] = name
    for key in IDS:
        commands = {'status': 'systemctl --user is-active ' + unit(key)}
        for action in ['start', 'stop']:
            commands[action] = f'systemctl --user {action} {unit(key)} && echo {action}:{key} >> {shlex.quote(str(LOG))}'
        row = dict(id=key, name='Fixture ' + key, isLlm=key in MODELS, commands=commands)
        if key in MODELS:
            row['endpoint'] = f'http://127.0.0.1:{PORTS[key]}'
        config['services'].append(row)
    tmp = CONFIG.with_suffix('.tmp')
    tmp.write_text(json.dumps(config))
    tmp.replace(CONFIG)


def fixture_units(lab):
    for key in IDS:
        program = '/usr/bin/sleep infinity'
        if key in MODELS:
            program = f'/usr/bin/python3 "{lab.public}/engine.py" {MODELS[key]} {PORTS[key]}'
        with (UNITS / unit(key)).open('x') as file:
            file.write(f'[Service]\nExecStart={program}\n')
    service('daemon-reload')
    write_config()


def observe(lab, active, expected):
    targets = lab.request(CONTROL)['targets']
    if len(targets) != 1:
        return False
    rows = targets[0].get('panel', {}).get('rows', [])
    if {r['id']: r['state'] for r in rows if not r.get('error')} != {key: 'running' if key in active else 'stopped' for key in IDS}:
        return False
    assert all(r['name'] == 'Fixture ' + r['id'] and bool(r.get('isLlm')) == (r['id'] in MODELS) for r in rows)
    for key in IDS:
        state = service('show', unit(key), '-p', 'ActiveState', '--value')
        if state != ('active' if key in active else 'inactive'):
            return False
        if key in active:
            assert service_pid(unit(key)) > 0
        if key in PORTS:
            with socket.socket() as sock:
                sock.settimeout(1)
                if (sock.connect_ex(('127.0.0.1', PORTS[key])) == 0) != (key in active):
                    return False
    if (LOG.read_text().splitlines() if LOG.exists() else []) != expected:
        return False
    return targets[0]['targetId']


def catalog(lab, active):
    reply = lab.request(API + 'models', status=(200, 502))
    if 'data' not in reply:
        return not active.intersection(MODELS) and reply.get('error') == 'provider_unavailable'
    return {row['id'] for row in reply['data']} == {MODELS[k] for k in active if k in MODELS}


def sample(lab, previous=0):
    targets = lab.request(ADMIN + 'hardware/status')['targets']
    if len(targets) != 1 or targets[0]['availability'] != 'fresh':
        return False
    row = targets[0]
    s = row['snapshot']
    assert s['cpu']['logicalCores'] > 0 and s['host']['uptimeSeconds'] > 0
    if previous and s['cpu']['utilizationPercent'] is None:
        return False
    if s['cpu']['utilizationPercent'] is not None:
        assert 0 <= s['cpu']['utilizationPercent'] <= 100
    assert 0 <= s['memory']['usedBytes'] <= s['memory']['totalBytes'] and s['memory']['totalBytes'] > 0
    assert all(0 <= fs['usedBytes'] <= fs['totalBytes'] and fs['totalBytes'] > 0 for fs in s['filesystems'])
    if lab.kind == 'native':
        assert s['filesystems'], 'no native disk telemetry'
    return row['sourceSampledAt'] if row['sourceSampledAt'] > previous else False


def lifecycle(lab):
    lab.step('pending-engine-token')
    created = lab.request(ENROLL, {}, status=(200, 201))
    command = created['command']
    token = re.fullmatch(r'curl -fsSL ' + re.escape(ORIGIN) + r'/engine/enroll\.sh \| TOKEN=([\w-]{22}) bash', command)[1]
    def rows():
        return lab.request(ENROLL)['enrollments']
    pending, = rows()
    assert pending['id'] == created['id'] and pending['usedAt'] is None
    lab.step('terminal:download-verify-install-register-no-input')
    interact(command, [('Downloading Rinca Engine for Linux', None),
                       ('Engine pairing verified by the Hub' if lab.mode == 'on' else 'Enrolled: ' + ORIGIN, None),
                       (ORIGIN + '/engine/services/SKILL.md', None), ('Hardware monitoring is enabled.', None)],
             secrets=[token], forbidden=['Device usage:', 'Device profile', 'Device name [', 'password for'])
    lab.step('one-enabled-service-and-private-registration')
    assert service('is-enabled', UNIT) == 'enabled'
    pid = service_pid(UNIT)
    assert pid > 0 and ROOT.stat().st_mode & 0o077 == 0 and not CONFIG.exists()
    executable = ROOT / 'hub-engine-daemon'
    assert executable.samefile(f'/proc/{pid}/exe')
    published, = lab.public.glob('hub-engine-daemon-linux-*')
    assert filecmp.cmp(executable, published, shallow=False), 'installed binary differs from published artifact'
    lab.step('verified-binary-and-systemd-pid')
    slots = list((ROOT / 'pairings').glob('*/lan.json' if lab.mode == 'off' else '*/pairing.json'))
    assert len(slots) == 1
    slot = slots[0].parent
    assert slot.stat().st_mode & 0o077 == 0
    assert [p.name for p in (ROOT / 'pairings').iterdir() if p.name != 'node.lock'] == [slot.name]
    registration = slot / ('enrollment.json' if lab.mode == 'on' else json.loads(slots[0].read_text())['Generation'] + '.json')
    assert registration.stat().st_mode & 0o077 == 0
    assert bool(json.loads(registration.read_text()).get('dial_url')) == (lab.mode == 'on')
    assert (slot / 'tailnet-address').exists() == (lab.mode == 'on')
    for path in [registration, ROOT / 'runtime.json', UNITS / UNIT, *slots]:
        assert token not in path.read_text(), 'temporary token persisted'
    lab.request('/engine/enroll', {'token': token}, status=401)
    lab.step('fresh-idle-hardware-two-samples')
    enrolled, = rows()
    assert enrolled['id'] == created['id'] and enrolled['usedAt'] and enrolled['deviceName'] == socket.gethostname().split('.')[0]
    first = wait(lambda: sample(lab))
    wait(lambda: sample(lab, first))
    topology = lab.request(ADMIN + 'hardware/topology')
    assert len(topology['targets']) == 1 and topology['targets'][0]['label'] == enrolled['deviceName']
    assert not lab.request(CONTROL)['targets'] and catalog(lab, set())
    lab.step('hot-load-three-services')
    fixture_units(lab)
    active, events = set(), []
    target = wait(lambda: observe(lab, active, events))
    for op in ('start:a', 'start:worker', 'stop:a', 'start:b', 'stop:worker', 'stop:b'):
        lab.step('hub-control:' + op)
        action, key = op.split(':')
        lab.request(CONTROL + '/' + target, {'service': {'id': key, 'action': action}}, status=202)
        (active.add if action == 'start' else active.remove)(key)
        events.append(op)
        wait(lambda: observe(lab, active, events))
        wait(lambda: catalog(lab, active))
        for engine in active.intersection(MODELS):
            reply = lab.request(API + 'chat/completions', {'model': MODELS[engine], 'messages': [{'role':'user','content':'fixture'}]})
            assert reply['model'] == MODELS[engine] and reply['choices'][0]['message']['content'] == 'fixture'
    lab.step('rename-without-restart')
    write_config('IRL Engine')
    wait(lambda: rows()[0]['deviceName'] == 'IRL Engine')
    topology = lab.request(ADMIN + 'hardware/topology')
    assert len(topology['targets']) == 1 and topology['targets'][0]['label'] == 'IRL Engine'
    assert len(topology['endpoints']) == 2 and rows()[0]['id'] == created['id'] and service_pid(UNIT) == pid
    assert observe(lab, active, events) == target
    lab.step('unenroll-and-retire')
    lab.request(ENROLL + '/' + created['id'], method='DELETE', status=(200, 204))
    wait(lambda: not registration.exists())
    topology = lab.request(ADMIN + 'hardware/topology')
    assert not rows() and not topology['targets'] and not topology['endpoints'] and not lab.request(CONTROL)['targets']
    assert service_pid(UNIT) == pid


def onboard(lab):
    assert not LOG.exists() and not any((UNITS / name).exists() for name in [UNIT, *map(unit, IDS)])
    try:
        lifecycle(lab)
    finally:
        for name in [UNIT, *map(unit, IDS)]:
            if (UNITS / name).exists():
                subprocess.run(['systemctl', '--user', 'disable', '--now', name], capture_output=True, timeout=20, check=True)
                (UNITS / name).unlink()
        service('daemon-reload')

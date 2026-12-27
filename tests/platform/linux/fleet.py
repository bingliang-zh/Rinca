"""A real Fleet connection and Pi worker. Only the model is a fixture."""
import base64
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import subprocess
import threading

from scenario import HOME, ORIGIN, run, service, service_pid, wait
from terminal import interact

ROOT = HOME / '.hub-fleet-gateway'
UNIT = 'hub-fleet-gateway.service'
MODELS = HOME / '.pi/agent/models.json'
WORK = HOME / 'IRL workspace'
DEVICES = '/api/fleet/devices'
ENROLL = '/api/fleet/enrollments'


class Model(BaseHTTPRequestHandler):
    def log_message(self, *_):
        pass

    def do_POST(self):
        body = json.loads(self.rfile.read(int(self.headers['Content-Length'])))
        messages = body['messages']
        if self.path != '/v1/chat/completions' or body.get('model') != 'fixture':
            return self.send_error(400)
        last = messages[-1]
        text = json.dumps(last.get('content'))
        if last['role'] == 'tool' and self.server.marker in text:
            self.server.events.append('read-result')
            reply = 'read verified'
        elif last['role'] == 'user' and 'IRL read' in text:
            if not any(t.get('function', {}).get('name') == 'read' for t in body.get('tools', [])):
                return self.send_error(400)
            self.server.events.append('read-request')
            reply = None
        elif last['role'] == 'user' and 'IRL greeting' in text:
            self.server.events.append('greeting')
            reply = 'hello world'
        else:
            return self.send_error(400)
        self.send_response(200)
        self.send_header('Content-Type', 'text/event-stream')
        self.end_headers()

        def emit(delta, finish=None):
            frame = dict(id='chatcmpl-irl', object='chat.completion.chunk', created=1, model='fixture',
                         choices=[dict(index=0, delta=delta, finish_reason=finish)])
            self.wfile.write(('data: ' + json.dumps(frame) + '\n\n').encode())
            self.wfile.flush()

        emit({'role': 'assistant'})
        if reply:
            emit({'content': reply[:5]})
            emit({'content': reply[5:]})
            emit({}, 'stop')
        else:
            emit({'tool_calls': [dict(index=0, id='call_irl', type='function',
                    function=dict(name='read', arguments=json.dumps({'path': 'hello.txt'})))]})
            emit({}, 'tool_calls')
        self.wfile.write(b'data: [DONE]\n\n')


def connect(lab):
    lab.step('mint-owner-enrollment')
    issued = lab.request(ENROLL, {}, status=(200, 201))
    token = issued['token']
    assert re.fullmatch(r'[A-Za-z0-9_-]{43}', token)
    pending, = lab.request(ENROLL)['enrollments']
    assert pending['id'] == issued['id'] and not pending.get('usedAt')
    # Import the same pure builder as ConnectDialog. Never put the secret in argv.
    builder = (lab.public / 'connectCommand.ts').as_uri()
    program = "import {connectCommand} from '" + builder + "'; import fs from 'node:fs'; console.log(connectCommand(process.argv[1],fs.readFileSync(0,'utf8'),false))"
    command = run('node', '--experimental-strip-types', '--input-type=module', '-e', program, ORIGIN, input=token)
    assert command == f"curl -fsSL '{ORIGIN}/fleet/enroll.sh' | TOKEN='{token}' bash"
    lab.step('terminal:verify-exa-no-working-directory-skip-provider')
    steps = [('Node.js ', None), ('Pi ', None), ('Downloading Gateway for linux-', None),
             ('Verified the Gateway release ', None), ('Configure pi-web-access to use Exa for web search? [Y/n] ', 'N'),
             ('Keeping the existing pi-web-access search configuration.', None),
             (f'Pi working directory [{HOME}]: ', str(WORK)), ('Using the enrollment token supplied by the Hub.', None),
             ('Configure this Hub for local Pi? [y/N] ', 'N'), ('Gateway service is running.', None),
             ('Gateway commands:', None), ('Status:', None), ('Upgrade:', None), ('Uninstall:', None)]
    assert interact(command, steps, 300, [token, base64.b64encode(token.encode()).decode(), lab.key],
                    ['Enrollment token for ', 'Hub API key for ', 'password for']) == [4, 6, 8]
    lab.step('native-service-and-owner-confirmation')
    pid = service_pid(UNIT)
    assert service('is-enabled', UNIT) == 'enabled' and pid > 0
    assert Path(f'/proc/{pid}/exe').resolve().parent == ROOT / 'bin'
    assert ROOT.stat().st_mode & 0o077 == 0
    credentials = ROOT / 'credentials.json'
    assert credentials.stat().st_mode & 0o077 == 0 and token not in credentials.read_text()
    assert json.loads((ROOT / 'config.json').read_text())['defaultWorkingDirectory'] == str(WORK)
    pairing = json.loads(credentials.read_text())['hubs'][ORIGIN]
    assert bool(pairing.get('hubId')) == bool(pairing.get('dialUrl')) == (lab.mode == 'on')
    assert len(pairing['deviceToken']) == 43

    def connected():
        devices = lab.request(DEVICES)['devices']
        if len(devices) != 1 or not devices[0]['online'] or devices[0]['gatewayUpgradable']:
            return False
        row, = lab.request(ENROLL)['enrollments']
        assert row['id'] == issued['id'] and row['usedAt'] and row['deviceId'] == devices[0]['id']
        assert devices[0]['platform'] == 'Linux'
        return devices[0]['id']
    return DEVICES + '/' + wait(connected), pid


def chat(lab, model, device):
    lab.step('new-native-pi-session')
    sessions = device + '/sessions'
    sid = lab.request(sessions, {}, status=(200, 201))['id']
    assert sid
    path = sessions + '/' + sid
    wait(lambda: lab.request(path).get('pi'), 75)
    lab.request(path + '/model', {'provider': 'fixture', 'model': 'fixture'}, status=(200, 202, 204), text=True)

    def persisted(reply):
        session = lab.request(path)
        return not session['streaming'] and not session['temporary'] and any(
            msg['role'] == 'assistant' and msg.get('text') == reply for msg in session['messages'])

    for prompt, reply in [('IRL greeting', 'hello world'), ('IRL read hello.txt', 'read verified')]:
        lab.step('pi:' + prompt)
        lab.request(path + '/prompt', {'message': prompt}, status=(200, 202, 204), text=True)
        wait(lambda: persisted(reply), 60)
    assert model.events == ['greeting', 'read-request', 'read-result']
    assert persisted('hello world')
    assert any(sid in f.name for f in (HOME / '.pi/agent/sessions').rglob('*.jsonl'))
    lab.step('delete-session')
    lab.request(path, method='DELETE', status=(200, 204), text=True)


def onboard(lab):
    assert not WORK.exists() and not (HOME / '.config/systemd/user' / UNIT).exists()
    WORK.mkdir()
    model = ThreadingHTTPServer(('127.0.0.1', 0), Model)
    model.events = []
    model.marker = secrets.token_hex(16)
    (WORK / 'hello.txt').write_text(model.marker)
    threading.Thread(target=model.serve_forever, daemon=True).start()
    config = {'baseUrl': f'http://127.0.0.1:{model.server_port}/v1', 'api': 'openai-completions',
              'apiKey': 'fixture', 'models': [{'id':'fixture','name':'Fixture','supportsUsageInStreaming':False}]}
    MODELS.parent.mkdir(parents=True, exist_ok=True)
    with MODELS.open('x') as out:
        json.dump({'providers': {'fixture': config}}, out)
    original = MODELS.read_bytes()
    uninstall = f"curl -fsSL '{ORIGIN}/fleet/enroll.sh' | bash -s -- --uninstall"
    try:
        device, pid = connect(lab)
        chat(lab, model, device)
        lab.step('owner-unenroll')
        lab.request(device, method='DELETE', status=204)
        wait(lambda: not lab.request(DEVICES)['devices'])
        lab.step('uninstall-preserves-pi')
        interact(uninstall, [('Gateway directory removed; Pi and its packages were preserved.', None)], 90)
        assert not ROOT.exists() and not (HOME / '.config/systemd/user' / UNIT).exists()
        wait(lambda: not Path(f'/proc/{pid}').exists(), 10)
        assert MODELS.read_bytes() == original and shutil.which('pi') and run('pi', '--version')
    finally:
        model.shutdown()
        model.server_close()
        if ROOT.exists():
            subprocess.run(['systemctl', '--user', 'stop', UNIT], capture_output=True, timeout=15)
        MODELS.unlink(missing_ok=True)
        shutil.rmtree(WORK)

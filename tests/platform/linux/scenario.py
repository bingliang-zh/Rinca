"""Run one Linux onboarding contract inside a disposable VM or rehearsal container."""
import http.cookiejar
import json
import os
from pathlib import Path
import re
import ssl
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request

ORIGIN = 'https://compat-hub.test:4443'
HOME = Path.home()


def run(*args, **options):
    return subprocess.check_output(args, text=True, timeout=30, stderr=subprocess.DEVNULL, **options).strip()


def service(*args):
    return run('systemctl', '--user', *args)


def service_pid(unit):
    assert service('is-active', unit) == 'active'
    return int(service('show', unit, '-p', 'MainPID', '--value'))


def wait(check, seconds=45):
    end = time.monotonic() + seconds
    while True:
        try:
            result = check()
            if result:
                return result
        except (ConnectionError, TimeoutError, urllib.error.URLError, subprocess.CalledProcessError):
            pass
        if time.monotonic() >= end:
            raise AssertionError('observation timed out')
        time.sleep(0.6)


class Lab:
    def __init__(self, surface, mode, kind, public, out):
        self.surface, self.mode, self.kind = surface, mode, kind
        self.public, self.out = Path(public), Path(out)
        self.start = time.monotonic()
        self.steps = []
        self.key = ''
        self.csrf = 'trusted-lan'
        self.ca = str(self.public / 'ca.pem')
        def client(*handlers):
            return urllib.request.build_opener(urllib.request.ProxyHandler({}),
                urllib.request.HTTPSHandler(context=ssl.create_default_context(cafile=self.ca)), *handlers)
        self.admin = client(urllib.request.HTTPCookieProcessor(http.cookiejar.CookieJar()))
        self.public_api = client()  # An owner/device request must never borrow the Admin session.

    def step(self, name):
        print(f'{self.surface}/{self.mode}: {name}', flush=True)
        self.steps.append(dict(step=name, elapsed=round(time.monotonic()-self.start, 2)))

    def request(self, path, body=None, method=None, *, status=200, text=False):
        data = None if body is None else body if isinstance(body, bytes) else json.dumps(body).encode()
        admin = path.startswith('/admin/')
        headers = {'X-CSRF-Token': self.csrf} if admin else {}
        if body is not None and not isinstance(body, bytes):
            headers['Content-Type'] = 'application/json'
        if path.startswith('/api/') and self.key:
            headers['Authorization'] = 'Bearer ' + self.key
        req = urllib.request.Request(ORIGIN + path, data, headers, method=method)
        try:
            response = (self.admin if admin else self.public_api).open(req, timeout=50)
        except urllib.error.HTTPError as exc:
            response = exc
        with response:
            assert response.status in (status if isinstance(status, tuple) else (status,)), f'HTTP {response.status}'
            payload = response.read().decode()
            return payload if text else json.loads(payload) if payload else None

    def login(self):
        self.step('hub-health-and-owner')
        health = wait(lambda: self.request('/health'))
        assert health['ok'] and (health.get('accessMode') == 'trusted-lan') == (self.mode == 'off')
        if self.mode == 'on':
            html = self.request('/admin/login', text=True)
            form = re.search(r'name=.csrfToken. value=.([0-9a-f]+).', html)[1]
            self.csrf = form
            self.request('/admin/login', urllib.parse.urlencode(dict(username='lab-admin', password='lab-suite-password', csrfToken=form)).encode(), text=True)
            self.csrf = self.request('/admin/api/csrf')['csrfToken']
        self.key = self.request('/admin/api/keys', {'name': 'linux-irl'}, status=(200, 201))['key']
        assert self.key

    def execute(self):
        assert __debug__ and sys.platform == 'linux' and os.geteuid() != 0
        assert self.surface in ('engine', 'fleet') and self.mode in ('on', 'off')
        if self.kind == 'native':
            assert os.getenv('RUNNER_ENVIRONMENT') == 'github-hosted' and os.getenv('GITHUB_ACTIONS') == 'true'
        else:
            assert self.kind == 'container' and Path('/.dockerenv').exists() and HOME == Path('/home/fixture')
        os.umask(0o077)
        assert not any((HOME / p).exists() for p in ('.rinca/engine', '.hub-engine-daemon', '.hub-engine-daemon-managed', '.hub-fleet-gateway', '.pi/agent/models.json'))
        os.environ.update(CURL_CA_BUNDLE=self.ca, SSL_CERT_FILE=self.ca, NODE_EXTRA_CA_CERTS=self.ca)
        self.login()
        if self.surface == 'engine':
            from engine import onboard
        else:
            from fleet import onboard
        onboard(self)
        self.step('complete')
        with (self.out / 'evidence.json').open('x') as f:
            json.dump(dict(platform='linux', environment=self.kind, surface=self.surface, auth=self.mode, checks=self.steps, passed=True), f, indent=2)


if __name__ == '__main__':
    if not __debug__:
        raise SystemExit('Python assertions must be enabled')
    # Avoid loading a second copy of the common module from the scenarios.
    sys.modules['scenario'] = sys.modules[__name__]
    try:
        Lab(*sys.argv[1:]).execute()
    except Exception as error:
        # Do not print request bodies, process arguments, cookies or locals.
        import traceback
        for frame in traceback.extract_tb(error.__traceback__):
            if Path(frame.filename).parent == Path(__file__).parent:
                print(f'{Path(frame.filename).name}:{frame.lineno} {frame.name}', file=sys.stderr)
        detail = str(error) if isinstance(error, AssertionError) else type(error).__name__
        raise SystemExit('Linux platform test failed: ' + detail)

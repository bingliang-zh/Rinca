"""Docker-host maintenance of one instance. Never search for nodes by tag alone."""
import ipaddress
import json
import os
from pathlib import Path
import re
import sqlite3
import subprocess
import sys
import time
import uuid


ENGINE = Path('server/data/hub-engine-daemon')
INGRESS = ENGINE / 'hub-ingress-state'
RUNTIME = Path('.runtime/engine-headscale')


def snapshot(db, dest):
    if db.is_symlink() or not db.is_file() or not db.stat().st_size:
        raise ValueError('missing Headscale SQLite database')
    dest.touch(mode=0o600, exist_ok=False)
    src = sqlite3.connect(db.resolve().as_uri() + '?mode=ro', uri=True)
    dst = sqlite3.connect(dest)
    try:
        deadline = time.monotonic() + 60
        def check_timeout(*_):
            if time.monotonic() > deadline:
                raise TimeoutError('Headscale snapshot timed out')
        src.backup(dst, pages=256, progress=check_timeout)
        if dst.execute('PRAGMA quick_check').fetchall() != [('ok',)]:
            raise ValueError('Headscale backup integrity check failed')
    finally:
        dst.close()
        src.close()


def docker(*args):
    return subprocess.check_output(['docker', *args], timeout=60, text=True).strip()


def owned_storage(project):
    """Refuse external, custom-mounted or shared control planes for maintenance."""
    owner = project + '-headscale'
    info = json.loads(docker('inspect', '--format', '{{json .Mounts}}', owner))
    binds = {m['Destination']: m['Source'] for m in info if m['Type'] == 'bind'}
    for target, local in [('/var/lib/headscale', 'headscale/data'), ('/etc/headscale', 'headscale/config')]:
        expected = Path.cwd() / local
        if expected.resolve() != expected or binds.get(target) != str(expected):
            raise ValueError('expected a dedicated in-project Headscale mount')
    hub_mounts = json.loads(docker('inspect', '--format', '{{json .Mounts}}', project))
    binds = {m['Destination']: m['Source'] for m in hub_mounts if m['Type'] == 'bind'}
    for target, local in [('/app/server/data', 'server/data'), ('/run/engine-headscale', '.runtime/engine-headscale')]:
        expected = Path.cwd() / local
        if expected.resolve() != expected or binds.get(target) != str(expected):
            raise ValueError('unexpected Hub storage mount')
    return owner


def nodes(owner):
    return json.loads(docker('exec', owner, 'headscale', 'nodes', 'list', '-o', 'json'))


def current_node(rows, name, tag):
    matches = [n for n in rows if n.get('name') == name and n.get('online') and tag in (n.get('tags') or [])]
    if len(matches) != 1:
        raise ValueError('expected one online ingress node for this instance')
    node = matches[0]
    ips = [ip for ip in node.get('ip_addresses', []) if ipaddress.ip_address(ip) in ipaddress.ip_network('100.64.0.0/10')]
    if not node.get('machine_key') or not str(node.get('id', '')).isdigit() or len(ips) != 1:
        raise ValueError('incomplete ingress identity')
    return node


def fingerprint(node):
    return (node['id'], node['machine_key'], node['name'], sorted(node['ip_addresses']))


def retirement_id(rows, old, new, tag):
    live = current_node(rows, old['name'], tag)
    retired = [n for n in rows if n.get('id') == old['id']]
    if (len(retired) != 1 or retired[0].get('online') or tag not in (retired[0].get('tags') or []) or
            fingerprint(retired[0]) != fingerprint(old) or fingerprint(live) != fingerprint(new) or
            live['machine_key'] == old['machine_key'] or live['id'] == old['id']):
        raise ValueError('refusing to retire an unverified node')
    return int(old['id'])


def env():
    return dict(line.split('=', 1) for line in Path('.env').read_text().splitlines() if '=' in line and not line.startswith('#'))


def local_identity():
    identity = ENGINE / 'hub-instance-id'
    login = INGRESS / 'tailscaled.state'
    if (ENGINE.is_symlink() or identity.is_symlink() or not identity.is_file() or INGRESS.is_symlink()
            or login.is_symlink() or not login.is_file() or not login.stat().st_size):
        raise ValueError('restore the existing private ingress identity before deploying')
    return 'compat-' + str(uuid.UUID(identity.read_text().strip()))


def create_private(path):
    return os.fdopen(os.open(path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), 'w')


def save_secret(file, value):
    if not re.fullmatch(r'[A-Za-z0-9._-]{24,512}', value):
        raise ValueError('unexpected Headscale response')
    with create_private(file) as out:
        out.write(value + '\n')


def admission(owner, user, tag):
    if not re.fullmatch(r'[1-9][0-9]*', user) or not re.fullmatch(r'tag:[a-z][a-z0-9-]*', tag):
        raise ValueError('invalid ingress admission configuration')
    save_secret(RUNTIME / 'hub-ingress.join-key', docker('exec', owner, 'headscale', 'preauthkeys', 'create',
                '--user', user, '--tags', tag, '--expiration', '30m'))


def wait_online(owner, name, tag, expected=None, replacing=None):
    for _ in range(40):
        try:
            node = current_node(nodes(owner), name, tag)
        except ValueError:
            time.sleep(2)
            continue
        if replacing and node['machine_key'] == replacing['machine_key']:
            time.sleep(2)
            continue
        if expected and fingerprint(node) != fingerprint(expected):
            raise ValueError('ingress identity or IP changed during application upgrade')
        return node
    raise ValueError('ingress did not come online')


def reset(backup, managed):
    # Accept only the standard layout. Keep the operator's login but do not
    # import provider keys, sessions, previous Tailnet state or Fleet records.
    state = [Path('server/data'), Path('.runtime/secrets.env'), Path('.runtime/session.env'),
             Path('.agent-workspaces'), Path('.runtime/hardware-control')]
    login = None
    if managed:
        state.extend([RUNTIME, Path('headscale/data'), Path('headscale/run')])
        credentials = Path('server/data/credentials.json')
        if credentials.is_symlink():
            raise ValueError('unexpected login symlink')
        old = json.loads(credentials.read_text())
        login = {k: old[k] for k in ('adminUsername', 'adminPasswordHash')}
        login['sessionEpoch'] = 1
    archive = backup / 'previous-state'
    archive.mkdir(mode=0o700)
    for path in state:
        if path.resolve() != path.absolute():
            raise ValueError('state must not contain symlinks')
        if path.exists() and (path.stat().st_dev != archive.stat().st_dev or not os.access(path.parent, os.W_OK)):
            raise ValueError('state cannot be archived with an atomic rename')
    moved = []
    try:
        for path in state:
            if not path.exists():
                continue
            saved = archive / path
            saved.parent.mkdir(parents=True, exist_ok=True)
            path.rename(saved)
            moved.append((path, saved))
            if saved.is_dir():
                path.mkdir(mode=0o700)
        if managed:
            with create_private(credentials) as out:
                json.dump(login, out)
    except Exception:
        for path, saved in reversed(moved):
            if path.exists():
                path.rename(saved.with_name(saved.name + '.incomplete'))
            saved.rename(path)
        raise


def run(action, project, backup):
    cfg = env()
    if action in ('reset', 'rotate', 'bootstrap'):
        # Maintenance is scoped to an installer-owned project, never to any
        # arbitrary container using a similar name.
        if Path('.runtime/deploy-project').read_text().strip() != project:
            raise ValueError('maintenance requires an installer-owned instance')
        if not backup.is_dir() or backup.parent != Path.cwd().parent / (project + '-backups'):
            raise ValueError('invalid maintenance backup directory')
        if not (backup / 'members.txt').is_file():
            raise ValueError('missing archive verification receipt')
    if action == 'reset':
        if not (backup / 'service.tar.gz').is_file():
            raise ValueError('missing backup')
        reset(backup, cfg['TRUSTED_LAN_MODE'] == '0')
        return
    owner = owned_storage(project)
    tag = cfg.get('HUB_HEADSCALE_HUB_TAG', 'tag:hub')
    record = backup / 'ingress-before.json'
    if action == 'check-reset':
        if not Path('headscale/data/db.sqlite').is_file():
            raise ValueError('expected a provisioned Headscale data directory')
        return
    if action == 'snapshot-db':
        snapshot(Path('headscale/data/db.sqlite'), backup / 'headscale.sqlite')
        return
    if action == 'preflight':
        if cfg.get('HUB_DEVICE_LISTEN_PORT'):
            inventory = nodes(owner)
            old = current_node(inventory, local_identity(), tag)
            record.write_text(json.dumps({k: old[k] for k in ['id', 'name', 'machine_key', 'ip_addresses']}))
            (backup / 'node-ids.json').write_text(json.dumps([n['id'] for n in inventory]))
        return
    if action == 'verify':
        if record.exists():
            wait_online(owner, local_identity(), tag, json.loads(record.read_text()))
        elif cfg.get('HUB_DEVICE_LISTEN_PORT'):
            wait_online(owner, local_identity(), tag)
        return
    if action == 'bootstrap':
        # A deliberately reset, instance-owned control plane starts with no users.
        for _ in range(30):
            try:
                users = json.loads(docker('exec', owner, 'headscale', 'users', 'list', '-o', 'json'))
                break
            except subprocess.CalledProcessError:
                time.sleep(1)
        else:
            raise ValueError('Headscale not ready')
        if users or nodes(owner):
            raise ValueError('expected empty dedicated Headscale after reset')
        docker('exec', owner, 'headscale', 'users', 'create', 'rinca')
        users = json.loads(docker('exec', owner, 'headscale', 'users', 'list', '-o', 'json'))
        if len(users) != 1 or users[0].get('name') != 'rinca':
            raise ValueError('unexpected Headscale user after initialization')
        user = str(users[0]['id'])
        save_secret(RUNTIME / 'management.token', docker('exec', owner, 'headscale', 'apikeys', 'create', '--expiration', '90d'))
        admission(owner, user, tag)
        # The ingress supervisor needs the ID before the first enrollment.
        ENGINE.mkdir(mode=0o700, parents=True, exist_ok=True)
        with create_private(ENGINE / 'hub-instance-id') as out:
            out.write(str(uuid.uuid4()) + '\n')
        lines = [line for line in Path('.env').read_text().splitlines()
                 if line.partition('=')[0] not in ('HUB_HEADSCALE_USER_ID', 'HUB_ENGINE_LINK_HUB_USER_ID')]
        temp = Path('.env.lifecycle')
        with create_private(temp) as out:
            out.write('\n'.join(lines + ['HUB_HEADSCALE_USER_ID=' + user, 'HUB_ENGINE_LINK_HUB_USER_ID=' + user]) + '\n')
        temp.replace('.env')
        return
    old = json.loads(record.read_text())
    if action == 'rotate':
        previous_ids = json.loads((backup / 'node-ids.json').read_text())
        matches = [n for n in nodes(owner) if n['id'] == old['id']]
        if len(matches) != 1 or old['name'] != local_identity() or fingerprint(matches[0]) != fingerprint(old):
            raise ValueError('ingress changed since backup')
        key = RUNTIME / 'hub-ingress.join-key'
        if key.exists():
            key.rename(backup / 'old-ingress-key')
        try:
            admission(owner, cfg.get('HUB_ENGINE_LINK_HUB_USER_ID') or cfg['HUB_HEADSCALE_USER_ID'], tag)
            INGRESS.rename(backup / 'previous-ingress')
            docker('start', project)
            new = wait_online(owner, old['name'], tag, replacing=old)
            for _ in range(30):
                if docker('inspect', '-f', '{{.State.Health.Status}}', project) == 'healthy':
                    break
                time.sleep(2)
            else:
                raise ValueError('new Hub failed its health check')
            # A healthy HTTP process and an online peer do not prove that
            # the replacement persisted its local login for the next restart.
            if local_identity() != old['name']:
                raise ValueError('Hub instance changed during rotation')
            if new['id'] in previous_ids:
                raise ValueError('refusing to adopt a pre-existing node')
            identifier = retirement_id(nodes(owner), old, new, tag)
        except Exception:
            docker('stop', '--time', '30', project)
            if (backup / 'previous-ingress').exists():
                if INGRESS.exists():
                    INGRESS.rename(backup / 'failed-ingress')
                (backup / 'previous-ingress').rename(INGRESS)
            key.unlink(missing_ok=True)
            if (backup / 'old-ingress-key').exists():
                (backup / 'old-ingress-key').rename(key)
            docker('start', project)
            raise
        # After issuing deletion the result may be ambiguous. Never revert to
        # an identity that might already be retired, or delete by tag/name.
        docker('exec', owner, 'headscale', 'nodes', 'delete', '-i', str(identifier), '--force')
        key.unlink(missing_ok=True)
        wait_online(owner, old['name'], tag, new)
        if any(n['id'] == old['id'] for n in nodes(owner)):
            raise ValueError('old ingress retirement is not confirmed')
        return
    raise ValueError('unknown lifecycle operation')


if __name__ == '__main__':
    os.umask(0o077)
    run(sys.argv[1], sys.argv[2], Path(sys.argv[3]))

"""Build-side packaging and operator-side retrieval. Never run build tools on Preview."""
import datetime
import gzip
import hashlib
import json
from pathlib import Path
import re
import shutil
import subprocess
import sys
import urllib.request

INSTALLERS = tuple(
    f'hub-engine-daemon-{os}-{arch}' + ('.exe' if os == 'windows' else '')
    for os in ('linux', 'darwin', 'windows') for arch in ('amd64', 'arm64')
)
PREVIEW = r'\d+\.\d+\.\d+-preview\.\d{8}\.[a-f0-9]+'


def identity(revision, version, target):
    if not (re.fullmatch('[0-9a-f]{40}', revision) and target in ('runtime', 'searxng-runtime')
            and re.fullmatch(r'(?:\d+\.\d+\.\d+|' + PREVIEW + ')', version, re.ASCII) and len(version) <= 90):
        raise ValueError('invalid build revision, version or Hub target')
    return dict(revision=revision, version=version, target=target, platform='linux/amd64')


def stamp(root, revision, version, target):
    identity(revision, version, target)
    path = root / 'app-metadata.json'
    data = json.loads(path.read_text())
    if version != data['version'] and not re.fullmatch(PREVIEW, version):
        raise ValueError('cannot override a release version')
    data['version'] = version
    path.write_text(json.dumps(data, indent=2) + '\n')


def checksum(path):
    result = hashlib.sha256()
    with path.open('rb') as src:
        for block in iter(lambda: src.read(1024 * 1024), b''):
            result.update(block)
    return result.hexdigest()


def pack(root, revision, version, target, hub, pi):
    manifest = identity(revision, version, target)
    checksums = {}
    for name in INSTALLERS:
        raw, compressed = root / name, root / (name + '.gz')
        with raw.open('rb') as src, compressed.open('wb') as output:
            with gzip.GzipFile(filename='', mode='wb', fileobj=output, mtime=0) as dst:
                shutil.copyfileobj(src, dst)
        checksums[name] = checksum(raw)
        checksums[compressed.name] = checksum(compressed)
        raw.unlink()
    manifest.update(hub=hub, pi=pi, checksums=checksums,
                    built_at=datetime.datetime.now(datetime.timezone.utc).isoformat())
    (root / 'manifest.json').write_text(json.dumps(manifest, indent=2) + '\n')
    verify(root, revision, version, target)


def verify(root, revision, version, target):
    manifest = json.loads((root / 'manifest.json').read_text())
    for key, expected in identity(revision, version, target).items():
        if manifest.get(key) != expected:
            raise ValueError(f'artifact {key} mismatch')
    for image in ('hub', 'pi'):
        if not re.fullmatch('sha256:[0-9a-f]{64}', manifest.get(image, '')):
            raise ValueError(f'invalid {image} digest')
    compressed, raw = [], []
    hashes = manifest['checksums']
    # Generate checksum lists only for the fixed filenames; never accept paths
    # supplied by the downloaded manifest.
    for name in INSTALLERS:
        gz = root / (name + '.gz')
        if not re.fullmatch('[0-9a-f]{64}', hashes[name]) or checksum(gz) != hashes[gz.name]:
            raise ValueError(f'installer checksum mismatch: {name}')
        compressed.append(f'{hashes[gz.name]}  {gz.name}\n')
        raw.append(f'{hashes[name]}  {name}\n')
    (root / 'SHA256SUMS').write_text(''.join(compressed))
    (root / 'RAW_SHA256SUMS').write_text(''.join(raw))
    (root / 'revision').write_text(revision + '\n')
    return manifest['hub'], manifest['pi']


def matches(run, title):
    return (run['event'] == 'workflow_dispatch' and run['head_branch'] == 'main'
            and run['path'] == '.github/workflows/build.yml' and run['conclusion'] == 'success'
            and run['display_title'] == title)


def bundle_digest(files, attempt):
    # Resolve the immutable digest through the successful Actions run, never
    # from a mutable registry tag or an arbitrary caller-supplied registry.
    pattern = rf'preview-bundle-{attempt}-([a-f0-9]{{64}})'
    matches = [match[1] for file in files if not file['expired']
               if (match := re.fullmatch(pattern, file['name']))]
    if len(matches) > 1:
        raise ValueError('ambiguous OCI bundle for build attempt')
    return 'sha256:' + matches[0] if matches else None


def fetch(root, revision, version, target, repo, run_id):
    identity(revision, version, target)
    if not re.fullmatch(r'[\w.-]+/[\w.-]+', repo, re.ASCII):
        raise ValueError('expected a GitHub owner/repository')
    title = f'Preview {revision} {version} {target}'

    def api(path):
        with urllib.request.urlopen(f'https://api.github.com/repos/{repo}/actions/{path}', timeout=30) as result:
            return json.load(result)

    def digest_for(run):
        files = api(f"runs/{run['id']}/artifacts?per_page=100")['artifacts']
        return bundle_digest(files, run['run_attempt'])

    if not run_id:
        builds = api('workflows/build.yml/runs?branch=main&event=workflow_dispatch&status=success&per_page=50')
        for run in builds['workflow_runs']:
            if matches(run, title) and digest_for(run):
                run_id = str(run['id'])
                break
    if not run_id:
        url = subprocess.check_output(['gh', 'workflow', 'run', 'build.yml', '-R', repo, '--ref', 'main',
                                       '-f', f'revision={revision}', '-f', f'version={version}',
                                       '-f', f'target={target}'], text=True).strip()
        print(f'Dispatched build: {url}', flush=True)
        run_id = url.rsplit('/', 1)[-1]
        if not run_id.isdecimal():
            raise ValueError('gh did not return a build URL; supply --artifact-run after the build finishes')
        subprocess.run(['gh', 'run', 'watch', run_id, '-R', repo, '--exit-status', '--interval', '20'], check=True)
    if not run_id.isdecimal():
        raise ValueError('invalid build run ID')
    run = api(f'runs/{run_id}')
    if not matches(run, title) or run['head_repository']['full_name'].lower() != repo.lower():
        raise ValueError('expected a successful main build of the selected revision, version and target')
    print(f"Preview build: {run['html_url']} (attempt {run['run_attempt']})", flush=True)
    digest = digest_for(run)
    if not digest:
        raise ValueError('missing or expired build receipt')
    prefix = 'ghcr.io/' + repo.lower()
    subprocess.run(['oras', 'pull', '--output', str(root), f'{prefix}-bundle@{digest}'], check=True)
    hub, pi = verify(root, revision, version, target)
    (root / 'images').write_text(f'{prefix}-hub@{hub} {prefix}-pi-agent@{pi}\n')


if __name__ == '__main__':
    command, directory, *args = sys.argv[1:]
    try:
        {'stamp': stamp, 'pack': pack, 'fetch': fetch}[command](Path(directory), *args)
    except (ValueError, KeyError, OSError, subprocess.CalledProcessError) as error:
        sys.exit(f'Preview artifacts: {error}')

"""Resolve a local installation without dispatching a Preview workflow."""
import json
from pathlib import Path
import re
import subprocess
import sys
import urllib.request

from preview_artifacts import INSTALLERS, bundle_digest, fetch, identity, matches, pack, stamp


def git(*args):
    return subprocess.check_output(['git', *args], text=True).strip()


def api(repo, path):
    with urllib.request.urlopen(f'https://api.github.com/repos/{repo}/actions/{path}', timeout=30) as response:
        return json.load(response)


def find_build(repo, revision, version):
    page = 1
    while True:
        runs = api(repo, f'workflows/build.yml/runs?branch=main&event=workflow_dispatch&status=success&per_page=100&page={page}')['workflow_runs']
        for run in runs:
            if not matches(run, f'Preview {revision} {version} searxng-runtime'):
                continue
            files = api(repo, f"runs/{run['id']}/artifacts?per_page=100")['artifacts']
            if bundle_digest(files, run['run_attempt']):
                return str(run['id'])
        if len(runs) < 100 or page == 10:
            return ''
        page += 1


def resolve(root, commit, run_id, arch):
    origin = git('remote', 'get-url', 'origin')
    match = re.fullmatch(r'(?:git@github.com:|https://github.com/)([\w.-]+/[\w.-]+)', origin.removesuffix('.git'))
    repo = match[1] if match else None
    if run_id:
        if not repo or not run_id.isdecimal() or arch != 'x86_64':
            raise ValueError('expected a numeric GitHub artifact run on linux/amd64')
        title = api(repo, f'runs/{run_id}')['display_title']
        build = re.fullmatch(r'Preview ([0-9a-f]{40}) (\S+) (runtime|searxng-runtime)', title)
        if not build:
            raise ValueError('invalid build title')
        commit = commit or build[1]
    if not commit:
        subprocess.run(['git', 'fetch', 'origin', 'main'], check=True)
        commit = 'FETCH_HEAD'
    elif not re.fullmatch('[0-9a-fA-F]{7,40}', commit):
        raise ValueError('expected a commit SHA')
    elif subprocess.run(['git', 'cat-file', '-e', commit + '^{commit}'], stderr=subprocess.DEVNULL).returncode:
        subprocess.run(['git', 'fetch', 'origin', 'main'], check=True)
    revision = git('rev-parse', '--verify', commit + '^{commit}')
    version = json.loads(git('show', revision + ':app-metadata.json'))['version']
    target = 'searxng-runtime'
    if run_id:
        if revision != build[1]:
            raise ValueError('artifact revision differs from --commit')
        version, target = build[2], build[3]
    elif repo and arch == 'x86_64':
        run_id = find_build(repo, revision, version)
    identity(revision, version, target)
    source = root / 'source'
    source.mkdir()
    with (root / 'tree.tar').open('wb') as archive:
        subprocess.run(['git', 'archive', revision], stdout=archive, check=True)
    subprocess.run(['tar', '-xf', root / 'tree.tar', '-C', source], check=True)
    stamp(source, revision, version, target)
    if run_id:
        fetch(root, revision, version, target, repo, run_id)
    (root / 'selection').write_text(f'{revision} {version} {target}\n')


def build_installers(root, revision, version, target, platform, hub, pi):
    import os
    for name in INSTALLERS:
        system, arch = name.removesuffix('.exe').split('-')[-2:]
        subprocess.run(['go', 'build', '-trimpath', '-buildvcs=false', '-ldflags=-s -w',
                        '-o', root / name, './cmd/hub-engine-daemon'], cwd=root / 'source',
                       env=dict(os.environ, GOOS=system, GOARCH=arch, CGO_ENABLED='0'), check=True)
    pack(root, revision, version, target, hub, pi)
    # Preview receipts describe linux/amd64. Local builds are native, and
    # the image IDs here are local config digests, not registry references.
    manifest = root / 'manifest.json'
    receipt = json.loads(manifest.read_text())
    receipt.update(platform=platform, source='local')
    manifest.write_text(json.dumps(receipt, indent=2) + '\n')


if __name__ == '__main__':
    action, directory, *args = sys.argv[1:]
    {'resolve': resolve, 'installers': build_installers}[action](Path(directory).resolve(), *args)

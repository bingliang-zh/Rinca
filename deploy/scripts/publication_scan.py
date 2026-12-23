"""Fail closed on private material in staged OCI images and the release bundle."""
import gzip
import io
import json
import os
from pathlib import Path
import re
import sys
import tarfile

# The site-specific policy is supplied only to this step. Never print payloads,
# filenames or matches, including in exception messages from archive readers.
CREDENTIAL = re.compile(rb'gh[pousr]_[A-Za-z0-9]{36,}|github_pat_[A-Za-z0-9_]{70,}|'
                        rb'(?m:^-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----\s+[A-Za-z0-9+/]{40})|'
                        rb'/(?:Users|home)/[A-Za-z0-9_.-]+/(?:Services|Projects|Documents|Desktop)/')


class Policy:
    def __init__(self, text):
        self.forbidden = [line.strip().lower().encode() for line in text.splitlines() if line.strip()]
        if not self.forbidden:
            raise ValueError('missing publication policy')
        self.overlap = max(256, max(map(len, self.forbidden)))

    def scan(self, stream):
        tail = b''
        while chunk := stream.read(1024 * 1024):
            data = tail + chunk
            folded = data.lower()
            if any(term in folded for term in self.forbidden):
                raise ValueError('site policy match')
            if CREDENTIAL.search(data):
                raise ValueError('built-in policy match')
            tail = data[-self.overlap:]

    def layer(self, path):
        # Read every historical layer independently, not a flattened rootfs.
        with tarfile.open(path, 'r|*') as layer:
            for member in layer:
                if member.size and Path(member.name).name in ('.env', '.npmrc', 'id_rsa', 'id_ed25519', 'credentials.json'):
                    raise ValueError('private file')
                self.scan(io.BytesIO((member.name + '\n' + member.linkname).encode()))
                if member.isfile():
                    self.scan(layer.extractfile(member))

    def image(self, root):
        def blob(descriptor):
            digest = descriptor['digest']
            if not re.fullmatch('sha256:[0-9a-f]{64}', digest):
                raise ValueError('invalid OCI descriptor')
            return root / 'blobs' / 'sha256' / digest[7:]

        def metadata(path):
            data = path.read_bytes()
            self.scan(io.BytesIO(data))
            return json.loads(data)

        # This pipeline publishes single-platform images without extra attestations.
        manifest, = metadata(root / 'index.json')['manifests']
        image = metadata(blob(manifest))
        config = metadata(blob(image['config']))
        if (config['os'], config['architecture']) != ('linux', 'amd64') or not image['layers']:
            raise ValueError('invalid image')
        for layer in image['layers']:
            self.layer(blob(layer))
        print(f"Verified {len(image['layers'])} OCI layers", flush=True)

    def bundle(self, root):
        for path in root.iterdir():
            with path.open('rb') as stream:
                self.scan(stream)
            if path.suffix == '.gz':
                with gzip.open(path) as stream:
                    self.scan(stream)


if __name__ == '__main__':
    try:
        policy = Policy(os.environ.get('PUBLICATION_DENYLIST', ''))
        if len(sys.argv) == 3 and sys.argv[1] == '--installers-only':
            policy.bundle(Path(sys.argv[2]))
            print('Verified uncompressed installers')
        else:
            hub, pi, bundle = map(Path, sys.argv[1:])
            for image in (hub, pi):
                policy.image(image)
            policy.bundle(bundle)
            print('Verified compressed installers and manifest')
    except Exception:
        sys.exit('Publication refused: missing policy, unsafe content or unreadable build output. Inspect privately.')

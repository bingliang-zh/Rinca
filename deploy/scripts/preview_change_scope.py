#!/usr/bin/env python3
"""Classify changed paths for Flow A Light's Compose service scope."""
import sys


def classify(paths: list[str]) -> str:
    full_paths = ('deploy/pi-agent/', 'deploy/migrations/', 'package.json',
                  'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.dockerignore',
                  'docker-compose')
    hub_paths = ('app-metadata.json', 'Dockerfile', 'docker-entrypoint.sh',
                 'server/', 'web/', 'deploy/searxng/')
    host_paths = ('docs/', 'deploy/hardware-control-agent/', 'deploy/scripts/', 'deploy/tests/', 'deploy/SPEC.md',
                  'deploy/VERIFICATION.md', 'scripts/', 'AGENTS.md', 'README')
    for path in paths:
        if path.startswith(full_paths):
            return 'full'
        if path.startswith(hub_paths + host_paths):
            continue
        return 'full'
    return 'hub-only'


if __name__ == '__main__':
    print(classify([line.rstrip('\n') for line in sys.stdin]))

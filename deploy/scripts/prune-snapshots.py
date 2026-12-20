"""Keep deployment snapshots within the per-environment retention cap."""
import argparse
import re
import shutil
import stat
from pathlib import Path

PATTERNS = {
    'prod': re.compile(r'ai-proxy-hub-prod-backup-([0-9]{8})-([0-9]{6})\.tar\.gz'),
    'preview': re.compile(
        r'pre-(?:refresh|cleanup|fleet-recovery|riko-restore)-([0-9]{8})T([0-9]{6})Z(?:-[a-z0-9]+)?'
    ),
}
MAX_KEEP = 5


def prune(environment, roots, keep, protect, dry_run):
    pattern = PATTERNS[environment]
    expected_type = stat.S_ISREG if environment == 'prod' else stat.S_ISDIR
    snapshots = {}
    for root in roots:
        if root.is_symlink():
            raise ValueError(f'Refusing symlink backup root: {root}')
        root = root.resolve()
        try:
            for entry in root.iterdir():
                match = pattern.fullmatch(entry.name)
                if match and expected_type(entry.lstat().st_mode):
                    snapshots[entry] = match.groups()
        except FileNotFoundError:
            if root.exists():
                raise

    protected = protect.parent.resolve() / protect.name if protect else None
    if protected and protected not in snapshots:
        if environment == 'prod' or protected.exists() or protected.is_symlink():
            raise ValueError(f'Current rollback snapshot was not recognized: {protect}')

    ordered = sorted(snapshots, key=lambda path: (path == protected, snapshots[path], str(path)), reverse=True)
    for entry in ordered[min(keep, MAX_KEEP):]:
        print(f'{"Would prune" if dry_run else "Pruning"} {environment} snapshot: {entry}', flush=True)
        if not dry_run:
            if environment == 'prod':
                entry.unlink()
            else:
                shutil.rmtree(entry)

    print(f'{environment} snapshot retention: {min(len(ordered), keep, MAX_KEEP)} kept (limit {min(keep, MAX_KEEP)})')


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('environment', choices=PATTERNS)
    parser.add_argument('roots', nargs='+', type=Path)
    parser.add_argument('--keep', type=int, default=MAX_KEEP)
    parser.add_argument('--protect', type=Path)
    parser.add_argument('--dry-run', action='store_true')
    args = parser.parse_args()
    if args.keep < 1:
        parser.error('--keep must be positive')
    try:
        prune(args.environment, args.roots, args.keep, args.protect, args.dry_run)
    except (OSError, ValueError) as error:
        parser.exit(1, f'Snapshot retention failed: {error}\n')


if __name__ == '__main__':
    main()

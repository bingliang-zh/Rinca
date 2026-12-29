#!/usr/bin/env python3
"""One-time migration: copy non-internal user API key verification hashes from Production to Preview.

Opens Production strictly read-only, preserves all existing Preview-only API keys
and Fleet/workspace owners, optionally snapshots Preview's SQLite database via
the SQLite backup API before writing, and never prints raw hashes.
"""
import argparse
import os
import shutil
import sqlite3
from contextlib import closing
from pathlib import Path

INTERNAL_ID_PREFIX = '__ai_proxy_hub_%'
TRUSTED_LAN = '__ai_proxy_hub_trusted_lan__'


def connect(path: Path, mode: str) -> sqlite3.Connection:
    return sqlite3.connect(path.resolve().as_uri() + '?mode=' + mode, uri=True, timeout=15)


def list_tables(db: sqlite3.Connection) -> set[str]:
    return {
        row[0]
        for row in db.execute(
            "SELECT name FROM sqlite_master WHERE type='table' AND name NOT GLOB 'sqlite_*'"
        )
    }


def quick_check(db: sqlite3.Connection) -> None:
    if db.execute('PRAGMA quick_check').fetchall() != [('ok',)]:
        raise ValueError('SQLite database failed PRAGMA quick_check')


def check_owners(db: sqlite3.Connection) -> None:
    present = list_tables(db)
    for table in (*[t for t in sorted(present) if t.startswith('fleet_')], 'workspace_state', 'workspace_transaction_clients'):
        if table not in present:
            continue
        columns = {row[1] for row in db.execute(f'PRAGMA table_info({table})')}
        if 'api_key_id' not in columns:
            continue
        if db.execute(
            f'''SELECT 1 FROM {table} AS state WHERE state.api_key_id != ?
                AND NOT EXISTS (SELECT 1 FROM api_keys WHERE id = state.api_key_id) LIMIT 1''',
            (TRUSTED_LAN,),
        ).fetchone():
            raise ValueError(f'Preview {table} contains a record without a valid owner; aborting')


def backup_sqlite(source_db: Path, backup_dir: Path) -> Path:
    backup_dir.mkdir(mode=0o700, parents=True, exist_ok=False)
    target = backup_dir / source_db.name
    try:
        with closing(connect(source_db, 'ro')) as live, closing(connect(target, 'rwc')) as saved:
            live.backup(saved, pages=256, sleep=0.05)
            quick_check(saved)
    except BaseException:
        shutil.rmtree(backup_dir, ignore_errors=True)
        raise
    return target


def sync_api_key_hashes(
    prod_db_path: Path,
    preview_db_path: Path,
    *,
    dry_run: bool = False,
    backup_dir: Path | None = None,
) -> dict[str, int]:
    if prod_db_path.resolve().samefile(preview_db_path.resolve()):
        raise ValueError('Production and Preview must use distinct databases')

    with closing(connect(prod_db_path, 'ro')) as prod:
        prod.execute('BEGIN')
        prod_tables = list_tables(prod)
        if 'api_keys' not in prod_tables:
            raise ValueError('Production database is missing api_keys table')

        prod_keys = prod.execute(
            '''SELECT id, name, key_hash, key_prefix, created_at, enabled
               FROM api_keys
               WHERE id NOT LIKE ?
               ORDER BY created_at, id''',
            (INTERNAL_ID_PREFIX,),
        ).fetchall()
        key_ids = [row[0] for row in prod_keys]
        marks = ','.join('?' for _ in key_ids)

        prod_providers: dict[str, list[tuple[str, int]]] = {kid: [] for kid in key_ids}
        if key_ids and 'api_key_providers' in prod_tables:
            for api_key_id, provider_id, enabled in prod.execute(
                f'SELECT api_key_id, provider_id, enabled FROM api_key_providers WHERE api_key_id IN ({marks}) ORDER BY provider_id',
                key_ids,
            ):
                prod_providers[api_key_id].append((provider_id, enabled))

        prod_extra_providers: dict[str, list[tuple[str, int]]] = {kid: [] for kid in key_ids}
        if key_ids and 'api_key_extra_providers' in prod_tables:
            for api_key_id, provider_id, enabled in prod.execute(
                f'SELECT api_key_id, provider_id, enabled FROM api_key_extra_providers WHERE api_key_id IN ({marks}) ORDER BY provider_id',
                key_ids,
            ):
                prod_extra_providers[api_key_id].append((provider_id, enabled))

        prod_capabilities: dict[str, list[tuple[str, int, int]]] = {kid: [] for kid in key_ids}
        if key_ids and 'api_key_capabilities' in prod_tables:
            for api_key_id, capability, enabled, updated_at in prod.execute(
                f'SELECT api_key_id, capability, enabled, updated_at FROM api_key_capabilities WHERE api_key_id IN ({marks}) ORDER BY capability',
                key_ids,
            ):
                prod_capabilities[api_key_id].append((capability, enabled, updated_at))

    if backup_dir is not None and not dry_run:
        saved = backup_sqlite(preview_db_path, backup_dir)
        print(f'Verified Preview DB backup: {saved}')

    counts = {'inserted': 0, 'updated': 0, 'unchanged': 0, 'preserved_preview_only': 0}

    with closing(connect(preview_db_path, 'ro' if dry_run else 'rw')) as preview, preview:
        preview.execute('PRAGMA foreign_keys = ON')
        preview.execute('BEGIN' if dry_run else 'BEGIN IMMEDIATE')
        preview_tables = list_tables(preview)
        if 'api_keys' not in preview_tables:
            raise ValueError('Preview database is missing api_keys table')

        check_owners(preview)

        existing_rows = preview.execute(
            'SELECT id, name, key_hash, key_prefix, created_at, enabled FROM api_keys'
        ).fetchall()
        existing_by_id = {row[0]: row for row in existing_rows}
        existing_id_by_hash = {row[2]: row[0] for row in existing_rows}
        prod_id_set = set(key_ids)

        counts['preserved_preview_only'] = sum(
            1 for kid in existing_by_id if kid not in prod_id_set and not kid.startswith('__ai_proxy_hub_')
        )

        for kid, name, key_hash, key_prefix, created_at, enabled in prod_keys:
            owner_of_hash = existing_id_by_hash.get(key_hash)
            if owner_of_hash is not None and owner_of_hash != kid:
                raise ValueError(
                    f'Hash collision in Preview: production key id={kid} ({name}) matches existing preview key id={owner_of_hash}'
                )

            existing = existing_by_id.get(kid)
            if existing is None:
                action = 'insert'
                counts['inserted'] += 1
            else:
                existing_providers = (
                    preview.execute(
                        'SELECT provider_id, enabled FROM api_key_providers WHERE api_key_id = ? ORDER BY provider_id',
                        (kid,),
                    ).fetchall()
                    if 'api_key_providers' in preview_tables
                    else []
                )
                existing_extra = (
                    preview.execute(
                        'SELECT provider_id, enabled FROM api_key_extra_providers WHERE api_key_id = ? ORDER BY provider_id',
                        (kid,),
                    ).fetchall()
                    if 'api_key_extra_providers' in preview_tables
                    else []
                )
                existing_caps = (
                    preview.execute(
                        'SELECT capability, enabled, updated_at FROM api_key_capabilities WHERE api_key_id = ? ORDER BY capability',
                        (kid,),
                    ).fetchall()
                    if 'api_key_capabilities' in preview_tables
                    else []
                )
                if (
                    existing == (kid, name, key_hash, key_prefix, created_at, enabled)
                    and existing_providers == prod_providers[kid]
                    and existing_extra == prod_extra_providers[kid]
                    and existing_caps == prod_capabilities[kid]
                ):
                    action = 'unchanged'
                    counts['unchanged'] += 1
                else:
                    action = 'update'
                    counts['updated'] += 1

            print(f'[{action}] id={kid} name={name!r} prefix={key_prefix} enabled={enabled}')
            if dry_run or action == 'unchanged':
                continue

            if action == 'insert':
                preview.execute(
                    '''INSERT INTO api_keys (id, name, key_hash, key_prefix, created_at, last_used_at, enabled)
                       VALUES (?, ?, ?, ?, ?, NULL, ?)''',
                    (kid, name, key_hash, key_prefix, created_at, enabled),
                )
            else:
                preview.execute(
                    '''UPDATE api_keys
                       SET name = ?, key_hash = ?, key_prefix = ?, created_at = ?, enabled = ?
                       WHERE id = ?''',
                    (name, key_hash, key_prefix, created_at, enabled, kid),
                )

            if 'api_key_providers' in preview_tables:
                preview.execute('DELETE FROM api_key_providers WHERE api_key_id = ?', (kid,))
                preview.executemany(
                    'INSERT INTO api_key_providers (api_key_id, provider_id, enabled) VALUES (?, ?, ?)',
                    [(kid, p, e) for p, e in prod_providers[kid]],
                )
            if 'api_key_extra_providers' in preview_tables:
                preview.execute('DELETE FROM api_key_extra_providers WHERE api_key_id = ?', (kid,))
                preview.executemany(
                    'INSERT INTO api_key_extra_providers (api_key_id, provider_id, enabled) VALUES (?, ?, ?)',
                    [(kid, p, e) for p, e in prod_extra_providers[kid]],
                )
            if 'api_key_capabilities' in preview_tables:
                preview.execute('DELETE FROM api_key_capabilities WHERE api_key_id = ?', (kid,))
                preview.executemany(
                    'INSERT INTO api_key_capabilities (api_key_id, capability, enabled, updated_at) VALUES (?, ?, ?, ?)',
                    [(kid, c, e, u) for c, e, u in prod_capabilities[kid]],
                )

        if not dry_run:
            check_owners(preview)
            quick_check(preview)

    mode_label = 'Dry-run complete' if dry_run else 'Sync complete'
    print(
        f'{mode_label}: inserted={counts["inserted"]} updated={counts["updated"]} '
        f'unchanged={counts["unchanged"]} preserved_preview_only={counts["preserved_preview_only"]}'
    )
    return counts


def main() -> None:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--prod-db', required=True, type=Path, help='Path to Production hub.db (opened read-only)')
    parser.add_argument('--preview-db', required=True, type=Path, help='Path to Preview hub.db')
    parser.add_argument('--backup-dir', type=Path, help='Directory to write a verified Preview DB backup before modifying')
    parser.add_argument('--dry-run', action='store_true', help='Inspect planned changes without modifying Preview')
    args = parser.parse_args()
    os.umask(0o077)
    sync_api_key_hashes(args.prod_db, args.preview_db, dry_run=args.dry_run, backup_dir=args.backup_dir)


if __name__ == '__main__':
    main()

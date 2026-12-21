#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export SCRIPT_DIR

python3 - "$@" <<'PY'
import argparse
import os
import re
import sqlite3
import subprocess
import sys
from collections import defaultdict
from pathlib import Path

script_dir = Path(os.environ["SCRIPT_DIR"])
default_migrations_dir = (script_dir.parent / "migrations" / "data").resolve()
version_re = re.compile(r"^[0-9]{8}\.[0-9]+$")
edge_re = re.compile(r"^(unversioned|[0-9]{8}\.[0-9]+)-to-([0-9]{8}\.[0-9]+)\.sh$")


def fail(message: str) -> None:
    raise SystemExit(message)


def read_text(path: Path) -> str:
    return path.read_text(encoding="utf-8").strip()


def validate_version(value: str, *, allow_unversioned: bool = False) -> None:
    if allow_unversioned and value == "unversioned":
        return
    if not version_re.match(value):
        fail(f"invalid data version: {value}")


def detect_current(data_dir: Path) -> str:
    sidecar = data_dir / "DATA_VERSION"
    if sidecar.exists():
        value = read_text(sidecar)
        validate_version(value)
        return value
    return "unversioned"


def validate_data_dir(data_dir: Path, expected: str) -> None:
    sidecar = data_dir / "DATA_VERSION"
    if not sidecar.exists():
        fail(f"missing DATA_VERSION in {data_dir}")
    actual = read_text(sidecar)
    if actual != expected:
        fail(f"DATA_VERSION mismatch: expected {expected}, found {actual}")

    hub_db = data_dir / "hub.db"
    if not hub_db.exists():
        fail(f"missing hub.db in {data_dir}")
    con = sqlite3.connect(hub_db)
    try:
        quick_check = con.execute("PRAGMA quick_check").fetchone()
        if not quick_check or quick_check[0] != "ok":
            fail("hub.db failed PRAGMA quick_check")
        tables = {
            row[0]
            for row in con.execute(
                "SELECT name FROM sqlite_master WHERE type = 'table'"
            ).fetchall()
        }
        required_tables = {"api_keys", "api_key_providers", "requests", "sessions"}
        missing = sorted(required_tables - tables)
        if missing:
            fail(f"hub.db missing required tables: {', '.join(missing)}")
        request_columns = {
            row[1] for row in con.execute("PRAGMA table_info(requests)").fetchall()
        }
        required_columns = {
            "provider",
            "public_path",
            "upstream_path",
            "reasoning_enabled",
            "reasoning_effort",
        }
        missing_columns = sorted(required_columns - request_columns)
        if missing_columns:
            fail(f"requests missing required columns: {', '.join(missing_columns)}")
        # Custom migration graphs used by tooling own their schema contract.
        if migrations_dir == default_migrations_dir and tuple(map(int, expected.split('.'))) >= (20260702, 1):
            fleet_requirements = {
                "fleet_workspaces": ({"api_key_id", "id", "name", "name_key", "is_default", "data", "position", "updated_at"},
                                     {"fleet_one_default", "fleet_workspace_position"}),
                "fleet_workspace_clients": ({"api_key_id", "workspace_id", "client_id", "sequence", "payload_hash"}, set()),
            }
            for table, (expected_columns, expected_indexes) in fleet_requirements.items():
                actual_columns = {row[1] for row in con.execute(f"PRAGMA table_info({table})")}
                actual_indexes = {row[1] for row in con.execute(f"PRAGMA index_list({table})")}
                if not expected_columns <= actual_columns or not expected_indexes <= actual_indexes or "order_key" in actual_columns:
                    fail(f"hub.db has an incompatible {table} schema for data version {expected}")
        if migrations_dir == default_migrations_dir and tuple(map(int, expected.split('.'))) >= (20260702, 2):
            device_order = {row[1] for row in con.execute('PRAGMA table_info(fleet_device_order)')}
            if not {'api_key_id', 'data', 'updated_at'} <= device_order or 'workspace_state' in tables:
                fail(f"hub.db has incompatible Fleet device-order storage for data version {expected}")
        if migrations_dir == default_migrations_dir and (20260702, 5) <= tuple(map(int, expected.split('.'))) < (20260702, 8):
            columns = {row[1] for row in con.execute('PRAGMA table_info(device_compat_enrollments)')}
            indexes = {row[1] for row in con.execute('PRAGMA index_list(device_compat_enrollments)')}
            if not {'device_name', 'registration_token_hash', 'tailnet_key_id'} <= columns or 'idx_device_compat_registration_token' not in indexes:
                fail(f"hub.db has incompatible Compat registration storage for data version {expected}")
            if tuple(map(int, expected.split('.'))) >= (20260702, 6) and not {
                'monitor_token', 'control_token', 'hardware_origin', 'hardware_hub_id',
                'continuation_token_hash', 'tailnet_key_box', 'tailnet_key_expires_at', 'tailnet_recovering', 'revoked_at',
            } <= columns:
                fail(f"hub.db has incompatible Compat capability storage for data version {expected}")
            if tuple(map(int, expected.split('.'))) >= (20260702, 7) and not {'control_grant_hash', 'control_grant_created_at'} <= columns:
                fail(f"hub.db has incompatible Compat control authorization storage for data version {expected}")
        if migrations_dir == default_migrations_dir and tuple(map(int, expected.split('.'))) >= (20260702, 8):
            # Unified enrollment kernel (spec 63): two structurally parallel
            # enrollment tables replace the legacy Compat registration store.
            enrollment_requirements = {
                'engine_enrollments': {'id', 'token_hash', 'name_hint', 'created_at', 'used_at', 'device_id', 'revoked_at'},
                'fleet_enrollments': {'id', 'api_key_id', 'token_hash', 'tag', 'created_at', 'used_at', 'revoked_at', 'device_id'},
            }
            for table, required in enrollment_requirements.items():
                actual = {row[1] for row in con.execute(f'PRAGMA table_info({table})')}
                if not required <= actual:
                    fail(f"hub.db has incompatible {table} storage for data version {expected}")
            # Spec 63: no inbound monitor/control credential columns remain.
            retired_engine_columns = {'monitor_token', 'control_token', 'control_grant_hash', 'control_grant_created_at'}
            actual_engine = {row[1] for row in con.execute('PRAGMA table_info(engine_enrollments)')}
            if actual_engine & retired_engine_columns:
                fail(f"hub.db keeps retired engine credential columns for data version {expected}")
            if 'device_compat_enrollments' in tables:
                fail(f"hub.db keeps retired device_compat_enrollments for data version {expected}")
            if 'fleet_enrollments_owner' not in {row[1] for row in con.execute('PRAGMA index_list(fleet_enrollments)')}:
                fail(f"hub.db has incompatible fleet enrollment indexing for data version {expected}")
        if migrations_dir == default_migrations_dir and tuple(map(int, expected.split('.'))) >= (20260702, 10):
            engine = {row[1] for row in con.execute('PRAGMA table_info(engine_enrollments)')}
            if not {'continuation_token_hash', 'tailnet_key_id', 'tailnet_key_box', 'tailnet_key_expires_at',
                    'tailnet_recovering', 'finalize_token_box'} <= engine:
                fail(f"hub.db has incomplete Engine enrollment storage for data version {expected}")
            retirements = {row[1] for row in con.execute('PRAGMA table_info(tailnet_node_retirements)')}
            if not {'key_id', 'tag', 'not_before'} <= retirements:
                fail(f"hub.db has incomplete tailnet retirement storage for data version {expected}")
        if migrations_dir == default_migrations_dir and tuple(map(int, expected.split('.'))) >= (20260702, 11):
            # Fixture databases may predate fleet_devices entirely (the .8/.9/.11
            # steps carry the same allowance): no table, nothing to require.
            existing = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type = 'table'")}
            if 'fleet_devices' in existing:
                fleet = {row[1] for row in con.execute('PRAGMA table_info(fleet_devices)')}
                if 'removing_at' not in fleet:
                    fail(f"hub.db has incomplete Fleet device removal storage for data version {expected}")
        if migrations_dir == default_migrations_dir and tuple(map(int, expected.split('.'))) >= (20260702, 12):
            fleet = {row[1] for row in con.execute('PRAGMA table_info(fleet_enrollments)')}
            indexes = {row[1] for row in con.execute('PRAGMA index_list(fleet_enrollments)')}
            if 'staged_token_hash' not in fleet or 'idx_fleet_staged_token' not in indexes:
                fail(f"hub.db has incomplete Fleet enrollment confirmation storage for data version {expected}")
    finally:
        con.close()


def load_edges(migrations_dir: Path):
    graph = defaultdict(list)
    scripts = {}
    for path in sorted(migrations_dir.iterdir()):
        if not path.is_file():
            continue
        match = edge_re.match(path.name)
        if not match:
            continue
        source, target = match.groups()
        graph[source].append(target)
        scripts[(source, target)] = path
    return graph, scripts


def find_paths(graph, source: str, target: str):
    paths = []

    def visit(node: str, path: list[str]) -> None:
        if node == target:
            paths.append(path[:])
            return
        for next_node in graph.get(node, []):
            if next_node in path:
                continue
            visit(next_node, path + [next_node])
            if len(paths) > 1:
                return

    visit(source, [source])
    return paths


parser = argparse.ArgumentParser(description="Run ai-proxy-hub data migrations")
parser.add_argument("--data-dir", required=True)
parser.add_argument("--from", dest="from_version")
parser.add_argument("--to", dest="to_version")
parser.add_argument("--migrations-dir", default=str(default_migrations_dir))
args = parser.parse_args()

data_dir = Path(args.data_dir).resolve()
migrations_dir = Path(args.migrations_dir).resolve()
data_dir.mkdir(parents=True, exist_ok=True)

target = args.to_version or read_text(migrations_dir / "VERSION")
validate_version(target)

current = detect_current(data_dir)
source = args.from_version or current
validate_version(source, allow_unversioned=True)
if source != current:
    fail(f"--from {source} does not match detected data version {current}")

print(f"[migrate-data] data_dir={data_dir} from={source} to={target}")


if source == target:
    validate_data_dir(data_dir, target)
    print("[migrate-data] already at target version")
    sys.exit(0)

graph, scripts = load_edges(migrations_dir)
paths = find_paths(graph, source, target)
if not paths:
    fail(f"no migration path from {source} to {target}")
if len(paths) > 1:
    fail(f"multiple migration paths from {source} to {target}")

path = paths[0]
for edge_source, edge_target in zip(path, path[1:]):
    script = scripts[(edge_source, edge_target)]
    print(f"[migrate-data] running {edge_source} -> {edge_target}: {script.name}")
    env = os.environ.copy()
    env.update({
        "DATA_DIR": str(data_dir),
        "FROM_VERSION": edge_source,
        "TO_VERSION": edge_target,
    })
    subprocess.run(
        ["bash", str(script), "--data-dir", str(data_dir), "--from", edge_source, "--to", edge_target],
        check=True,
        env=env,
    )
    (data_dir / "DATA_VERSION").write_text(edge_target + "\n", encoding="utf-8")

validate_data_dir(data_dir, target)
print(f"[migrate-data] migrated to {target}")
PY

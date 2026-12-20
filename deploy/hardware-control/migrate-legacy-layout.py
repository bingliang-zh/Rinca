#!/usr/bin/env python3
"""Merge the retired two-directory hardware runtime into one config.json.

Instances created before the merge kept ``.runtime/hardware-monitor/config.json``
(top-level ``groups``/``targets``) next to ``.runtime/hardware-control/config.json``
(top-level ``targets``). The Hub now reads both capabilities from the control
file, so both legacy files must be folded into it.

The migration is additive: the legacy monitor config and its tokens stay in
place, because a Hub image built before the merge still reads them. That lets a
host cut over the runtime directory ahead of the image and roll back either one
independently.

Usage: migrate-legacy-layout.py <instance-dir>/.runtime [--dry-run]
"""

import argparse
import json
import os
import shutil
import sys

MONITOR_SECTION = "monitor"
CONTROL_SECTION = "control"


def host_token(source_dir: str, container_path: str) -> str:
    """Map a container token path back to its host copy."""
    name = os.path.basename(container_path)
    candidate = os.path.join(source_dir, "tokens", name)
    if not os.path.exists(candidate):
        raise SystemExit(
            f"missing host token {candidate} for configured path {container_path}"
        )
    return candidate


def rewrite_tokens(section: dict, source_dir: str, target_dir: str, kind: str) -> None:
    for target in section["targets"]:
        source = host_token(source_dir, target["tokenFile"])
        name = os.path.basename(source)
        destination = os.path.join(target_dir, name)
        if os.path.abspath(source) != os.path.abspath(destination):
            shutil.copy2(source, destination)
        target["tokenFile"] = f"/run/hardware-control/tokens/{kind}/{name}"


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("runtime_dir", help="path to <instance-dir>/.runtime")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    root = os.path.abspath(args.runtime_dir)
    legacy_monitor = os.path.join(root, "hardware-monitor")
    control_dir = os.path.join(root, "hardware-control")
    merged_path = os.path.join(control_dir, "config.json")
    monitor_tokens = os.path.join(control_dir, "tokens", "monitor")
    control_tokens = os.path.join(control_dir, "tokens", "control")

    if not os.path.isdir(control_dir):
        raise SystemExit(f"{control_dir} is missing")

    for path in (monitor_tokens, control_tokens):
        if not args.dry_run:
            os.makedirs(path, exist_ok=True)

    merged: dict = {}
    monitor_config = os.path.join(legacy_monitor, "config.json")
    if os.path.exists(monitor_config):
        with open(monitor_config, encoding="utf-8") as source:
            legacy = json.load(source)
        if CONTROL_SECTION in legacy or MONITOR_SECTION in legacy:
            raise SystemExit("legacy monitor config is already merged")
        rewrite_tokens(legacy, legacy_monitor, monitor_tokens, "monitor")
        merged[MONITOR_SECTION] = legacy

    if os.path.exists(merged_path):
        with open(merged_path, encoding="utf-8") as source:
            existing = json.load(source)
        if MONITOR_SECTION in existing or CONTROL_SECTION in existing:
            print("already merged; nothing to do")
            return 0
        rewrite_tokens(existing, control_dir, control_tokens, "control")
        merged[CONTROL_SECTION] = existing

    print("sections:", ", ".join(sorted(merged)) or "(none)")
    if args.dry_run:
        print(json.dumps(merged, indent=2)[:400])
        return 0

    temporary = merged_path + ".tmp"
    with open(temporary, "w", encoding="utf-8") as target:
        json.dump(merged, target, indent=2)
        target.write("\n")
    os.chmod(temporary, 0o644)
    os.replace(temporary, merged_path)
    print("wrote", merged_path)
    return 0


if __name__ == "__main__":
    sys.exit(main())

#!/usr/bin/env bash
# Real-device (os-matrix) verification per spec 63 "Real-world behavior is
# scripted": the service-manager and pseudo-terminal properties Docker
# cannot show, run against the always-on hardware hosts. Reachable from
# `pnpm test:all` through test:e2e:real; the pack itself is pending the
# dedicated Windows/Linux/macOS runner hosts.
set -euo pipefail

# Comma-separated always-on host identifiers (e.g. "mac,linux-vm,windows11").
# Empty means no real-device host is registered yet, so the suite reports a
# visible skip instead of pretending to have run.
targets=${HUB_REAL_DEVICE_TARGETS:-}
if [[ -z "$targets" ]]; then
  echo 'SKIP real-device matrix: HUB_REAL_DEVICE_TARGETS is empty (no always-on host registered).'
  exit 0
fi

# TODO(real-devices): implement the os-matrix pack, one target at a time:
#   - macOS host: launchd user service lifecycle for the fleet gateway.
#   - Linux systemd-capable host/container: systemd user unit lifecycle.
#   - Windows host: connect.ps1 enrollment through the ConPTY contract —
#     interactive Pi session, interrupt cadence, no orphan worker, restart
#     recovery (mirrors the validation experiment that froze spec 61's
#     worker process launch and PTY contract).
# Each target runs scripted only and must emit a JSON evidence report plus
# a nonzero exit on any unproven step, under the same five-minute
# wall-clock budget the deploy suites use (spec 63, Mode-matrix e2e
# verification). A configured target that produces no evidence is a
# failure, never a skip.
echo 'FAIL real-device matrix: targets are configured but the pack is not implemented yet.' >&2
exit 1

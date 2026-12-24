#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."
if [[ $(uname -s) == Linux ]]; then
  python3 -B deploy/tests/linux-onboard.test.py
  python3 -B deploy/tests/fleet-linux-installer.test.py
else
  # The actual connector validates both uname and Node's compiled platform.
  # Do not emulate a Linux platform by patching Node on a developer Mac.
  docker run --rm --network none -v "$PWD:/repo:ro" -w /repo node:22-bookworm bash -ec '
    python3 -B deploy/tests/linux-onboard.test.py
    python3 -B deploy/tests/fleet-linux-installer.test.py'
fi

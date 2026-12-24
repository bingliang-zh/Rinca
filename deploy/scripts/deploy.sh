#!/usr/bin/env bash
# Canonical entry point for Docker-host installations; use the local engine.
set -euo pipefail
scripts=$(cd "$(dirname "$0")" && pwd)
exec bash "$scripts/deploy-local.sh" --name rinca "$@"

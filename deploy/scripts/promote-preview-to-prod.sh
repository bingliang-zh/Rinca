#!/usr/bin/env bash
set -euo pipefail

# Compatibility wrapper for the former preview-consuming deployment command.
# Obsolete preview/identity flags are accepted and ignored; production now
# deploys from an immutable release tag without touching the preview instance.

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ARGS=()

while [[ $# -gt 0 ]]; do
  case "$1" in
    --preview-dir-name|--prod-container|--port-prod|--prod-domain)
      echo "warning: $1 is obsolete; production keeps its own .env and preview remains independent" >&2
      shift 2
      ;;
    *)
      ARGS+=("$1")
      shift
      ;;
  esac
done

exec "$SCRIPT_DIR/deploy-release-to-prod.sh" "${ARGS[@]}"

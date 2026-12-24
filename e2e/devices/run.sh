#!/usr/bin/env bash
# A single group invoked from pnpm has no parent test-suites queue.
set -euo pipefail
if [[ -z ${COMPAT_LAB_ENGINE_DIR:-} ]]; then
  COMPAT_LAB_ENGINE_DIR=$(mktemp -d)
  export COMPAT_LAB_ENGINE_DIR
  trap 'rm -rf -- "$COMPAT_LAB_ENGINE_DIR"' EXIT
fi
for scenario in "$@"; do
  file=${scenario%%:*}
  [[ $file =~ ^[a-z-]+\.test\.sh$ ]] || exit 2
  if [[ $scenario == *:* ]]; then
    bash "$(dirname "$0")/$file" "${scenario#*:}"
  else
    bash "$(dirname "$0")/$file"
  fi
done

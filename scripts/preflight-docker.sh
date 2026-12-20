#!/usr/bin/env bash
set -euo pipefail

container_name="${AI_PROXY_HUB_CONTAINER:-ai-proxy-hub}"

if ! docker inspect "$container_name" >/dev/null 2>&1; then
  echo "🔴 Container '$container_name' does not exist." >&2
  exit 1
fi

if [ "$(docker inspect --format '{{.State.Running}}' "$container_name")" != "true" ]; then
  echo "🔴 Container '$container_name' is not running." >&2
  exit 1
fi

docker exec -e AI_PROXY_HUB_ADMIN_COOKIE "$container_name" node --disable-warning=ExperimentalWarning dist/preflightCli.js "$@"

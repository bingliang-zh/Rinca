#!/usr/bin/env bash
# Container entrypoint for the hermetic Pi image E2E.
#
# Brings up a fresh hub, a real Pi session (image read, then source deleted)
# and the real gateway, then blocks forever — the vitest process drives the
# hub's mapped HTTP port and stops the container when done.
set -euo pipefail
cd /repo

export AI_PROXY_HUB_DATA_DIR=/tmp/hub-data
# Spec 63: every Hub now declares a network mode. This hermetic container runs
# no Headscale, so it is an auth-off (trusted-LAN) Hub; loopback arrival is
# the trusted network here.
export TRUSTED_LAN_MODE=1
export PI_CODING_AGENT_DIR=/tmp/pi-agent
mkdir -p /tmp/hub-data /tmp/pi-agent /tmp/gw-home /tmp/cwd

echo "=== pi on PATH: $(which pi) ($(pi --version 2>/dev/null || echo 'unknown'))"

echo "=== [1/4] bootstrap hub data and API keys"
pnpm --filter @hub/server exec tsx /repo/e2e/pi-image/bootstrap.mjs

echo "=== [2/4] start the real hub server"
pnpm --filter @hub/server exec tsx src/server.ts >/tmp/hub.log 2>&1 &
for _ in $(seq 1 120); do
  curl -fsS http://127.0.0.1:4000/health >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS http://127.0.0.1:4000/health >/dev/null || { echo "hub failed:"; tail -20 /tmp/hub.log; exit 1; }
echo "hub is up"

echo "=== [3/4] fabricate a session via the real Pi read tool"
node e2e/pi-image/fabricate.mjs

echo "=== [4/4] connect the real gateway"
node e2e/pi-image/gateway.mjs >/tmp/gateway.log 2>&1 &
echo "environment ready"

wait # Keep the container alive for the vitest assertions.

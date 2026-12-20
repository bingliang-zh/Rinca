#!/usr/bin/env bash
# Container entrypoint for the hermetic Fleet steering-queue E2E.
#
# Brings up the fake streaming model, a fresh hub, a real Pi session and the
# real gateway. The vitest process then prompts through the hub HTTP API and
# steers through the Pi TUI terminal-input route while the turn is active.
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

echo "=== [1/5] start the fixture model server"
node e2e/steering/fake-model.mjs >/tmp/fake-model.log 2>&1 &

echo "=== [2/5] bootstrap hub data and API keys"
pnpm --filter @hub/server exec tsx /repo/e2e/pi-image/bootstrap.mjs

echo "=== [3/5] start the real hub server"
pnpm --filter @hub/server exec tsx src/server.ts >/tmp/hub.log 2>&1 &
for _ in $(seq 1 120); do
  curl -fsS http://127.0.0.1:4000/health >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS http://127.0.0.1:4000/health >/dev/null || { echo "hub failed:"; tail -20 /tmp/hub.log; exit 1; }
echo "hub is up"

echo "=== [4/5] fabricate a session with a fixture model"
node e2e/steering/fabricate.mjs

echo "=== [5/5] connect the real gateway"
node e2e/pi-image/gateway.mjs >/tmp/gateway.log 2>&1 &
echo "environment ready"

wait # Keep the container alive for the vitest assertions.

#!/usr/bin/env bash
# Container entrypoint for the hermetic "open a large session in Fleet" E2E.
#
# Same shape as e2e/chat-paging: a fresh hub serves the real built /app SPA
# and the production Go Fleet gateway connects with a scripted Pi worker.
# The difference is
# the transcript: ~12 MB spread over hundreds of chunky messages, the shape
# of a day-long session whose chat pane used to spin forever. The vitest
# process then opens the session in a host-side Chromium and asserts the
# pane shows its newest messages without stalling.
set -euo pipefail
cd /repo

export AI_PROXY_HUB_DATA_DIR=/tmp/hub-data
# Spec 63: every Hub now declares a network mode. This hermetic container runs
# no Headscale, so it is an auth-off (trusted-LAN) Hub; loopback arrival is
# the trusted network here.
export TRUSTED_LAN_MODE=1
mkdir -p /tmp/hub-data /tmp/cwd /tmp/mock-device-agent

echo "=== [1/3] bootstrap hub data and API keys"
pnpm --filter @hub/server exec tsx /repo/e2e/pi-image/bootstrap.mjs

echo "=== [2/3] start the real hub server (serves the copied /app SPA)"
pnpm --filter @hub/server exec tsx src/server.ts >/tmp/hub.log 2>&1 &
for _ in $(seq 1 120); do
  curl -fsS http://127.0.0.1:4000/health >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS http://127.0.0.1:4000/health >/dev/null || { echo "hub failed:"; tail -20 /tmp/hub.log; exit 1; }
# The bundle is injected by the harness, not baked into the image: fail fast
# (with build instructions) rather than let a browser test hit an empty page.
curl -fsS http://127.0.0.1:4000/app/ | grep -q '<div id="root">' \
  || { echo "the hub does not serve a built /app SPA — run 'pnpm --filter @hub/app run build:container' first"; tail -5 /tmp/hub.log; exit 1; }
echo "hub is up and serves the app bundle"

echo "=== [3/3] connect the Go gateway"
export HUB_FLEET_GATEWAY_HOME=/tmp/fleet-gateway
export HUB_FLEET_GATEWAY_APP_DIR=/tmp/fleet-worker
export PI_CODING_AGENT_DIR=/tmp/mock-device-agent
mkdir -p "$HUB_FLEET_GATEWAY_APP_DIR"
cp e2e/chat-open-large/device.mjs "$HUB_FLEET_GATEWAY_APP_DIR/pi-native-worker.mjs"
node e2e/chat-open-large/device.mjs --seed
hub-fleet-gateway enroll http://127.0.0.1:4000 </dev/null
hub-fleet-gateway run >/tmp/device.log 2>&1 &
echo "environment ready"

wait # Keep the container alive for the vitest assertions.

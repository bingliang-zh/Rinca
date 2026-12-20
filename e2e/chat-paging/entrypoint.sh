#!/usr/bin/env bash
# Container entrypoint for the hermetic Fleet chat-pagination E2E.
#
# Brings up a fresh hub that serves the real built /app SPA and a mock Fleet
# device that speaks the real gateway protocol with the real gateway RPC
# layer and a scripted Pi transcript (e2e/chat-paging/device.mjs). The vitest
# process then scrolls a real chat pane to the top in a host-side Chromium,
# fires a /compact on the device mid-scroll and asserts the pane can still
# page all the way back to the first message afterwards. The SPA bundle is
# copied into the running container (the image build context excludes
# public/), so verify the hub really serves it before declaring readiness.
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

echo "=== [3/3] connect the mock device"
node e2e/chat-paging/device.mjs >/tmp/device.log 2>&1 &
echo "environment ready"

wait # Keep the container alive for the vitest assertions.

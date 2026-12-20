#!/usr/bin/env bash
# Container entrypoint for the hermetic session-title browser E2E.
#
# Brings up the fake streaming model, a fresh hub that serves the real built
# /app SPA, a real Pi session and the real gateway. The vitest process then
# drives the app in a host-side Chromium: it renames a session through the
# Pi TUI /name route and asserts the Fleet pane header follows over the
# session change stream. The SPA bundle is copied into the running container
# (the image build context excludes public/), so verify the hub really
# serves it before declaring readiness.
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

echo "=== [3/5] start the real hub server (serves the copied /app SPA)"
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

echo "=== [4/5] fabricate a session with a fixture model"
node e2e/session-title/fabricate.mjs

echo "=== [5/5] connect the real gateway"
node e2e/pi-image/gateway.mjs >/tmp/gateway.log 2>&1 &
echo "environment ready"

wait # Keep the container alive for the vitest assertions.

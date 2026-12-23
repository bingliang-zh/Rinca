#!/usr/bin/env bash
# Hub side of the Codex Windows-install E2E: bootstrap a fresh hub with an
# owner API key (shared bootstrap with the Pi image scenario) and keep the
# real hub serving on :4000. Unlike the Pi scenario this one needs no Pi,
# gateway or SPA bundle — only the anonymous /downloads routes and the
# key-authenticated /api/v1/models catalog.
set -euo pipefail
cd /repo

export AI_PROXY_HUB_DATA_DIR=/tmp/hub-data
# Same trusted-LAN (auth-off) Hub as the Pi scenario: an auth-on Hub must
# manage a Headscale, which this lab does not run.
export TRUSTED_LAN_MODE=1
mkdir -p /tmp/hub-data

echo "=== [1/2] bootstrap hub data and API keys"
pnpm --filter @hub/server exec tsx /repo/e2e/pi-image/bootstrap.mjs

echo "=== [2/2] start the real hub server"
pnpm --filter @hub/server exec tsx src/server.ts >/tmp/hub.log 2>&1 &
for _ in $(seq 1 120); do
  curl -fsS http://127.0.0.1:4000/health >/dev/null 2>&1 && break
  sleep 1
done
curl -fsS http://127.0.0.1:4000/health >/dev/null || { echo "hub failed:"; tail -20 /tmp/hub.log; exit 1; }
echo "hub is up"

wait # Keep the container alive for the vitest assertions.

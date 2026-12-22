#!/bin/sh
# Single-container bundle: ai-proxy-hub + SearXNG in ONE image.
#
# Runs SearXNG (granian) in the background as its own unprivileged user, waits
# until the search endpoint answers, then drops to the unprivileged Hub user
# (uid 1000) and execs the normal Hub entrypoint in the foreground so Docker
# signals reach a single PID. Any SearXNG failure must NOT block Hub startup:
# the Hub's own /health stays authoritative.
set -u

SEARXNG_PORT=${SEARXNG_PORT:-8080}
SEARXNG_BASE_URL=${SEARXNG_BASE_URL:-"http://127.0.0.1:${SEARXNG_PORT}/"}
HUB_UID=${AI_PROXY_HUB_BUNDLE_UID:-1000}
SEARXNG_UID=977

# Provider selection (spec 22 Exa revision): the bundled SearXNG only starts
# when it is the configured search backend. When PI_SEARCH_PROVIDER is set to
# anything else (e.g. "exa"), granian never launches and its ~140 MiB of RSS
# is never paid; the bundled image still works and the Hub runs unchanged.
# Empty/unset keeps the historical behavior (SearXNG starts, searxng is the
# default provider everywhere).
PI_SEARCH_PROVIDER=${PI_SEARCH_PROVIDER:-}

# Hub data dir (mirrors the Hub-only image: /app/server/data, uid 1000).
mkdir -p /app/server/data 2>/dev/null || true
[ "$(id -u)" -eq 0 ] && chown -R "${HUB_UID}:${HUB_UID}" /app/server/data 2>/dev/null || true

# SearXNG runtime dirs must be owned by the `searxng` uid so granian (dropped
# below) can write its cache.
mkdir -p /etc/searxng /var/cache/searxng 2>/dev/null || true
[ "$(id -u)" -eq 0 ] && chown -R "${SEARXNG_UID}:${SEARXNG_UID}" /var/cache/searxng /etc/searxng 2>/dev/null || true

# Inject a fresh random secret in place of the baked placeholder (this SearXNG
# has no !ENV secret expansion). Idempotent: a pasted real secret survives.
if [ -f /etc/searxng/settings.yml ] && grep -q '^[[:space:]]*secret_key:[[:space:]]*"__SEARXNG_SECRET__"' /etc/searxng/settings.yml 2>/dev/null; then
  SECRET=$(head -c 24 /dev/urandom | base64 | tr -dc 'a-zA-Z0-9')
  sed -i "s/__SEARXNG_SECRET__/$SECRET/g" /etc/searxng/settings.yml
  echo "[bundle] SearXNG runtime secret generated"
fi

if [ -n "$PI_SEARCH_PROVIDER" ] && [ "$PI_SEARCH_PROVIDER" != "searxng" ]; then
  echo "[bundle] PI_SEARCH_PROVIDER=$PI_SEARCH_PROVIDER: skipping bundled SearXNG (not the selected provider)"
else
  echo "[bundle] starting SearXNG on 0.0.0.0:${SEARXNG_PORT} ..."
  (
    cd /usr/local/searxng \
      && SEARXNG_PORT="$SEARXNG_PORT" GRANIAN_HOST=0.0.0.0 GRANIAN_PORT="$SEARXNG_PORT" \
         /usr/sbin/chpst -u "${SEARXNG_UID}:${SEARXNG_UID}" sh /usr/local/searxng/entrypoint.sh
  ) &
  SEARXNG_PID=$!

  # Wait for SearXNG; the official entrypoint prints version banner then serves.
  ready=0
  i=0
  while [ $i -lt 60 ]; do
    if wget -q -O /dev/null "http://127.0.0.1:${SEARXNG_PORT}/" 2>/dev/null; then
      ready=1
      break
    fi
    i=$((i + 1))
    sleep 1
  done
  [ "$ready" = 1 ] && echo "[bundle] SearXNG ready on :${SEARXNG_PORT}" \
                   || echo "[bundle] WARN SearXNG not ready after 60s (continuing)"
fi

echo "[bundle] starting ai-proxy-hub as uid ${HUB_UID} ..."
if [ "$(id -u)" -eq 0 ]; then
  # Drop privileges to the hub uid, then the standard Hub entrypoint (exec
  # node). Signals reach node as PID 1.
  exec /usr/sbin/chpst -u "${HUB_UID}:${HUB_UID}" \
    /usr/local/bin/docker-entrypoint.sh node --disable-warning=ExperimentalWarning dist/server.js
else
  exec /usr/local/bin/docker-entrypoint.sh node --disable-warning=ExperimentalWarning dist/server.js
fi

#!/bin/sh
# Pi agent bridge image entrypoint.
#
# The Pi SDK needs a WRITABLE agent dir: on an AgentSession it persists
# `${PI_CODING_AGENT_DIR}/auth.json`, and pi-web-access reads
# `${PI_CODING_AGENT_DIR}/web-search.json`. The image bakes BOTH locked-down
# web-search configs (searxng + exa variants) under /etc/pi-agent/ on a
# read-only rootfs; this wrapper materializes the one selected by
# PI_SEARCH_PROVIDER (default: searxng) into the writable agent dir so a turn
# never fails with EACCES. Operator-provided files are never overwritten.
set -u

AGENT_DIR=${PI_CODING_AGENT_DIR:-/tmp/pi-agent}
# Injectable in tests; the image always uses /etc/pi-agent.
BAKED_DIR=${PI_AGENT_BAKED_CONFIG_DIR:-/etc/pi-agent}
PROVIDER=${PI_SEARCH_PROVIDER:-searxng}
case "$PROVIDER" in
  searxng) BAKED="$BAKED_DIR/web-search.searxng.json" ;;
  exa)     BAKED="$BAKED_DIR/web-search.exa.json" ;;
  *)       BAKED="$BAKED_DIR/web-search.searxng.json" ;;
esac

mkdir -p "$AGENT_DIR"
if [ -f "$BAKED" ] && [ ! -f "$AGENT_DIR/web-search.json" ]; then
  cp "$BAKED" "$AGENT_DIR/web-search.json"
  echo "[pi-agent] materialized $PROVIDER web-search.json into $AGENT_DIR"
fi

exec "$@"

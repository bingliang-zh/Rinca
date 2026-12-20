#!/bin/sh
# Pi agent bridge image entrypoint.
#
# The Pi SDK needs a WRITABLE agent dir: on an AgentSession it persists
# `${PI_CODING_AGENT_DIR}/auth.json`, and pi-web-access reads
# `${PI_CODING_AGENT_DIR}/web-search.json`. The image bakes the locked-down
# web-search config at /etc/pi-agent/web-search.json on a read-only rootfs;
# this wrapper materializes it into the writable agent dir so a turn never
# fails with EACCES. Operator-provided files are never overwritten.
set -u

AGENT_DIR=${PI_CODING_AGENT_DIR:-/tmp/pi-agent}
BAKED=/etc/pi-agent/web-search.json

mkdir -p "$AGENT_DIR"
if [ -f "$BAKED" ] && [ ! -f "$AGENT_DIR/web-search.json" ]; then
  cp "$BAKED" "$AGENT_DIR/web-search.json"
  echo "[pi-agent] materialized web-search.json into $AGENT_DIR"
fi

exec "$@"

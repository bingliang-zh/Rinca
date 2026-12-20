#!/usr/bin/env bash
# Our engine mode stopped: give the miner back on both sparks.
# Releases ONLY engine-owned locks: our owner= markers, the DeepSeek recipe
# legacy texts, and the GLM unit's own lifecycle text. An operator lock is
# left in place; the watchdog then keeps the miner off.
set -euo pipefail
OURS_RE='(owner=dsv41|Spark engine .* serving|DeepSeek V4\.1-Flash .*mining (is intentionally stopped|intentionally stopped)|GLM systemd lifecycle hold)'
node() { # $1 = ssh host or empty for local
  local H="${1:-}"
  local body="
set -u
HOLD=/run/pearl-spark-guard/hold
[ -e \"\$HOLD\" ] || exit 0
if grep -qE \"$OURS_RE\" \"\$HOLD\"; then
  mkdir -p /run/pearl-spark-guard/archives 2>/dev/null || true
  mv -f \"\$HOLD\" \"/run/pearl-spark-guard/archives/hold.released-\$(date -u +%Y%m%dT%H%M%SZ)\" 2>/dev/null || rm -f \"\$HOLD\"
fi
"
  if [ -n "$H" ]; then ssh -o ConnectTimeout=8 "$H" "bash -s" <<<"$body" || true
  else bash -c "$body" || true; fi
}
node ""
node "${SPARK_WORKER_HOST:?Set SPARK_WORKER_HOST}"
echo "engine holds released; watchdog resumes mining unless an operator holds it"

#!/usr/bin/env bash
# Engine mode starting: take the Pearl miner offline on both sparks.
# Usage: hold.sh <owner-tag>   e.g. dsv41-1214 | dsv41-1017
# Creates OUR lock if none exists. A lock already present (another engine
# mid-teardown or an operator) is retained; the miner is stopped regardless.
set -euo pipefail
TAG="${1:?usage: hold.sh <owner-tag>}"
ROOT="$HOME/Services/pearl-miner"
OUR_TEXT="Spark engine $TAG serving; mining intentionally stopped (owner=$TAG)."

node() { # $1 = ssh host or empty for local
  local H="${1:-}"
  local body="
set -u
RUNTIME=/run/pearl-spark-guard
test -d \"\$RUNTIME\" || exit 0
export XDG_CONFIG_HOME=\"$ROOT/config\" XDG_STATE_HOME=\"$ROOT/state\" XDG_RUNTIME_DIR=/run/pearl-spark-miner
if [ ! -e \"\$RUNTIME/hold\" ]; then
  printf \"%s\n\" \"$OUR_TEXT\" > \"\$RUNTIME/hold\"; chmod 600 \"\$RUNTIME/hold\"
fi
\"$ROOT/bin/spark-pearl-miner\" stop >/dev/null 2>&1 || true
"
  if [ -n "$H" ]; then ssh -o ConnectTimeout=8 "$H" "bash -s" <<<"$body" || true
  else bash -c "$body" || true; fi
}
node ""
node "${SPARK_WORKER_HOST:?Set SPARK_WORKER_HOST}"
echo "miner held for $TAG (both sparks)"

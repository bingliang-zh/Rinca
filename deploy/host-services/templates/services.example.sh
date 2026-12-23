#!/usr/bin/env bash
# services/basalt-qwen38fn.sh — control-script contract reference.
# Instance-owned copy at ~/Services/_config/host-services/services/<name>.sh
# The panel only ever runs: start | stop | status | logs
set -Eeuo pipefail

readonly NAME="basalt-qwen38fn"
readonly RUN="$HOME/Services/_runstate/$NAME"
readonly BIN="$HOME/Services/basalt/basalt-v0.10.0-linux-x64/bin/basalt"
readonly CONFIG="$HOME/Services/basalt/basalt_config.json"

group_pgid() {  # the pidfile stores the PGID written at start
  local pid; pid=$(cat "$RUN/pid" 2>/dev/null || true)
  [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null && pgid=$(ps -o pgid= -p "$pid" | tr -d '[:space:]') && echo "$pgid"
  return 0
}

case "${1:-}" in
  start)
    mkdir -p "$RUN"
    group_pgid >/dev/null && exit 0            # already up: idempotent
    setsid "$BIN" serve --config "$CONFIG" --port 8080 >>"$RUN/$NAME.log" 2>&1 &
    pid=$!; printf '%s\n' "$pid" >"$RUN/pid"
    # readiness: the engine answers before start returns
    for _ in $(seq 1 120); do
      curl -fsS "http://127.0.0.1:8080/v1/models" >/dev/null 2>&1 && exit 0
      sleep 1
    done
    echo "start: not ready within 120s" >&2; exit 1
    ;;
  stop)
    pgid=$(group_pgid) || exit 0               # not running: never an error
    kill -TERM -- "-$pgid" 2>/dev/null || true
    for _ in $(seq 1 30); do kill -0 -- "-$pgid" 2>/dev/null || break; sleep 1; done
    kill -KILL -- "-$pgid" 2>/dev/null || true
    rm -f "$RUN/pid"
    ;;
  status)
    pid=$(cat "$RUN/pid" 2>/dev/null || true)
    if [[ -n "$pid" ]] && kill -0 "$pid" 2>/dev/null; then
      gpu=$(nvidia-smi --query-compute-apps=pid,gpu_mem_used --format=csv,noheader,nounits \
            | awk -F', *' -v p="$pid" '$1==p {s+=$2} END {print s+0}')
      printf '{"name":"%s","state":"running","pid":%s,"gpu_mib":%s,"exit":null}\n' "$NAME" "$pid" "$gpu"
    elif [[ -s "$RUN/last-exit" ]]; then
      printf '{"name":"%s","state":"failed","pid":null,"gpu_mib":null,"exit":%s}\n' "$NAME" "$(cat "$RUN/last-exit")"
    else
      printf '{"name":"%s","state":"stopped","pid":null,"gpu_mib":null,"exit":null}\n' "$NAME"
    fi
    ;;
  logs)
    exec tail -n 200 "$RUN/$NAME.log"
    ;;
  *)
    echo "usage: $0 start|stop|status|logs" >&2; exit 2
    ;;
esac

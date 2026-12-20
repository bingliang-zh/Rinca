#!/usr/bin/env bash

# GB10 双节点 vLLM 运行状态采集脚本。
#
# 该脚本部署到每个节点后独立运行，每隔一段时间记录：
#   - NVIDIA GPU 温度、功耗、频率和利用率；
#   - vLLM 容器状态、rank 0 健康检查和关键吞吐/错误日志；
#   - 两个 RDMA 数据接口的链路状态；
#   - 内核中的 NVIDIA、PCIe、温度、OOM 和链路告警。
#
# 默认配置：
#   container: vllm-b12x
#   interval:  10 秒
#   log:       /home/bl/Services/vllm-service/logs/vllm-monitor-<hostname>.log
#
# 用法：
#   nohup ./monitor-vllm.sh run 10 >/tmp/vllm-monitor-nohup.out 2>&1 &
#   ./monitor-vllm.sh status
#   ./monitor-vllm.sh stop
#
# 可通过 CONTAINER_NAME、MONITOR_INTERVAL_SECONDS 和 MONITOR_LOG_DIR
# 覆盖默认值。脚本只负责采集，不会启动性能测试或修改 vLLM 配置。

set -u

CONTAINER_NAME="${CONTAINER_NAME:-vllm-b12x}"
INTERVAL_SECONDS="${2:-${MONITOR_INTERVAL_SECONDS:-10}}"
LOG_DIR="${MONITOR_LOG_DIR:-/home/bl/Services/vllm-service/logs}"
NODE_NAME="$(hostname -s)"
LOG_FILE="${LOG_DIR}/vllm-monitor-${NODE_NAME}.log"
PID_FILE="/tmp/vllm-monitor-${CONTAINER_NAME}.pid"
LOCK_FILE="/tmp/vllm-monitor-${CONTAINER_NAME}.lock"

command_name="${1:-run}"

case "$command_name" in
  stop)
    if [[ -r "$PID_FILE" ]]; then
      monitor_pid="$(<"$PID_FILE")"
      if kill -0 "$monitor_pid" 2>/dev/null; then
        kill "$monitor_pid"
        echo "stopped pid=${monitor_pid}"
        exit 0
      fi
    fi
    echo "monitor is not running"
    exit 0
    ;;
  status)
    if [[ -r "$PID_FILE" ]]; then
      monitor_pid="$(<"$PID_FILE")"
      if kill -0 "$monitor_pid" 2>/dev/null; then
        echo "running pid=${monitor_pid} log=${LOG_FILE}"
        exit 0
      fi
    fi
    echo "not running log=${LOG_FILE}"
    exit 1
    ;;
  run)
    ;;
  *)
    echo "usage: $0 [run|stop|status] [interval_seconds]" >&2
    exit 2
    ;;
esac

if ! [[ "$INTERVAL_SECONDS" =~ ^[1-9][0-9]*$ ]]; then
  echo "interval must be a positive integer" >&2
  exit 2
fi

mkdir -p "$LOG_DIR"
exec 9>"$LOCK_FILE"
if ! flock -n 9; then
  echo "monitor is already running; use '$0 status'" >&2
  exit 1
fi

echo "$$" >"$PID_FILE"
trap 'rm -f "$PID_FILE"' EXIT INT TERM

node_rank="$(
  docker inspect --format '{{range .Config.Env}}{{println .}}{{end}}' "$CONTAINER_NAME" 2>/dev/null \
    | awk -F= '$1 == "NODE_RANK" {print $2; exit}'
)"
node_rank="${node_rank:-unknown}"

{
  echo "SESSION_START time=$(date --iso-8601=seconds) node=${NODE_NAME} rank=${node_rank} interval_s=${INTERVAL_SECONDS} container=${CONTAINER_NAME}"
  echo "GPU_FIELDS timestamp,name,temp_c,power_w,power_limit_w,graphics_clock_mhz,memory_clock_mhz,memory_used_mib,memory_total_mib,gpu_util_pct"
} >>"$LOG_FILE"

while true; do
  sample_time="$(date --iso-8601=seconds)"
  container_state="$(docker inspect --format '{{.State.Status}} restarts={{.RestartCount}}' "$CONTAINER_NAME" 2>/dev/null || echo 'missing')"

  link_100="$(cat /sys/class/net/enp1s0f1np1/operstate 2>/dev/null || echo 'missing')"
  link_101="$(cat /sys/class/net/enP2p1s0f1np1/operstate 2>/dev/null || echo 'missing')"

  if [[ "$node_rank" == "0" ]]; then
    health_code="$(curl --noproxy '*' -sS -o /dev/null -w '%{http_code}' --max-time 3 http://127.0.0.1:8888/health 2>/dev/null || true)"
    health_code="${health_code:-000}"
  else
    health_code="worker"
  fi

  gpu_sample="$(
    nvidia-smi \
      --query-gpu=timestamp,name,temperature.gpu,power.draw,power.limit,clocks.current.graphics,clocks.current.memory,memory.used,memory.total,utilization.gpu \
      --format=csv,noheader,nounits 2>&1 || true
  )"

  {
    echo "SAMPLE time=${sample_time} node=${NODE_NAME} rank=${node_rank} container=\"${container_state}\" health=${health_code} link100=${link_100} link101=${link_101}"
    echo "GPU ${gpu_sample}"
  } >>"$LOG_FILE"

  docker logs --since "$((INTERVAL_SECONDS + 2))s" "$CONTAINER_NAME" 2>&1 \
    | sed -r 's/\x1B\[[0-9;]*[mK]//g' \
    | grep -E 'Avg prompt throughput|Avg generation throughput|ERROR|NCCL WARN|WorkerProc initialization failed|NV_ERR|CUDA error' \
    | tail -n 5 \
    | sed "s/^/VLLM time=${sample_time} node=${NODE_NAME} /" \
    >>"$LOG_FILE" || true

  journalctl -k --since "-${INTERVAL_SECONDS} seconds" --no-pager 2>/dev/null \
    | grep -Ei 'NVRM|Xid|NV_ERR|AER|PCIe|thermal|overheat|watchdog|oom-kill|out of memory|link is down|lost carrier' \
    | tail -n 5 \
    | sed "s/^/KERNEL time=${sample_time} node=${NODE_NAME} /" \
    >>"$LOG_FILE" || true

  sleep "$INTERVAL_SECONDS"
done

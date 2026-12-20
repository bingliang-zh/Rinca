#!/usr/bin/env bash
#
# Uninstall the hardware monitor agent from one monitored host.
#
# Removes exactly the objects created by the systemd install documented in
# README.md:
#   - the hardware-monitor-agent unit (stop + disable), its unit file, and
#     the multi-user.target enable link
#   - /etc/ai-proxy-hub/hardware-monitor-agent.token and .env
#     (removes /etc/ai-proxy-hub only when it becomes empty)
#   - /opt/ai-proxy-hub/hardware-monitor-agent/ (the Go binary)
#     (removes /opt/ai-proxy-hub only when it becomes empty)
#   - the dedicated system user (default: hardware-monitor)
#
# The script never touches FRP configuration, the Hub instance's
# .runtime/hardware-control directory, or stored telemetry under server/data;
# those have their own documented removal steps (README "Rollback").
#
# Behavior: idempotent (safe to rerun), and fails closed while any process
# still runs as the dedicated user.
#
# Usage: sudo uninstall.sh [--dry-run] [--root DIR] [--user NAME]
#   --root DIR   Prefix all filesystem paths (testing hook; default /).
#   --user NAME  Dedicated user name (default: hardware-monitor).
set -euo pipefail

usage() {
  cat <<'EOF'
usage: uninstall.sh [--dry-run] [--root DIR] [--user NAME]
  --dry-run   print the actions without changing anything
  --root DIR  prefix all filesystem paths (testing hook; default /)
  --user NAME dedicated user name (default: hardware-monitor)
EOF
}

DRY_RUN=0
ROOT="/"
AGENT_USER="hardware-monitor"

while (($#)); do
  case "$1" in
    --dry-run) DRY_RUN=1 ;;
    --root) ROOT="${2:?--root requires a value}"; shift ;;
    --user) AGENT_USER="${2:?--user requires a value}"; shift ;;
    -h|--help) usage; exit 0 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
  shift
done

if [[ ! "$AGENT_USER" =~ ^[a-z_][a-z0-9_-]*$ ]]; then
  echo "error: invalid user name: $AGENT_USER" >&2
  exit 2
fi
if [[ "$ROOT" == "/" && "$(id -u)" -ne 0 ]]; then
  echo "error: $0 touches system paths; run it with sudo" >&2
  exit 1
fi

UNIT="hardware-monitor-agent.service"
UNIT_PATH="$ROOT/etc/systemd/system/$UNIT"
WANTS_LINK="$ROOT/etc/systemd/system/multi-user.target.wants/$UNIT"
ETC_DIR="$ROOT/etc/ai-proxy-hub"
TOKEN_FILE="$ETC_DIR/hardware-monitor-agent.token"
ENV_FILE="$ETC_DIR/hardware-monitor-agent.env"
OPT_DIR="$ROOT/opt/ai-proxy-hub/hardware-monitor-agent"
OPT_PARENT="$ROOT/opt/ai-proxy-hub"

log() { printf '%s\n' "$*"; }
run() {
  if ((DRY_RUN)); then
    log "dry-run: $*"
  else
    log "run: $*"
    "$@"
  fi
}
state_of() {
  # $1 = property, $2 = fallback value
  local value
  value="$(systemctl show -p "$1" --value "$UNIT" 2>/dev/null || true)"
  printf '%s' "${value:-$2}"
}

# 1. Stop and disable the unit before removing anything else.
if [[ "$(state_of LoadState not-found)" == "loaded" ]]; then
  if [[ "$(state_of ActiveState inactive)" == "active" ]]; then
    run systemctl stop "$UNIT"
  fi
  if [[ "$(state_of EnableState static)" == "enabled" ]]; then
    run systemctl disable "$UNIT"
  fi
else
  log "skip: unit $UNIT is not loaded"
fi

# 2. Fail closed while anything still runs as the dedicated user.
if pgrep -u "$AGENT_USER" >/dev/null 2>&1; then
  echo "error: processes still run as $AGENT_USER; stop them manually, then rerun" >&2
  exit 1
fi

# 3. Remove unit file and enable link, then reload systemd.
for path in "$UNIT_PATH" "$WANTS_LINK"; do
  if [[ -e "$path" ]]; then
    run rm -f -- "$path"
  fi
done
run systemctl daemon-reload

# 4. Remove the agent env and token file; drop the parent when empty.
for path in "$ENV_FILE" "$TOKEN_FILE"; do
  if [[ -e "$path" ]]; then
    run rm -f -- "$path"
  fi
done
if [[ -d "$ETC_DIR" && -z "$(ls -A -- "$ETC_DIR")" ]]; then
  run rmdir -- "$ETC_DIR"
fi

# 5. Remove the agent install directory; drop the parent when empty.
if [[ -e "$OPT_DIR" ]]; then
  run rm -rf -- "$OPT_DIR"
fi
if [[ -d "$OPT_PARENT" && -z "$(ls -A -- "$OPT_PARENT")" ]]; then
  run rmdir -- "$OPT_PARENT"
fi

# 6. Last: remove the dedicated user.
if getent passwd "$AGENT_USER" >/dev/null 2>&1; then
  run userdel "$AGENT_USER"
else
  log "skip: user $AGENT_USER does not exist"
fi

if ((DRY_RUN)); then
  log "dry-run complete: nothing was changed"
else
  log "done: hardware monitor agent uninstalled"
fi

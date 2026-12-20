#!/bin/sh
# Backup and rollback are handled by deployment workflows. Avoid creating a
# second full database copy on every container start.
if [ -n "${HUB_ENGINE_LINK_PORT:-}" ]; then
  # Same network namespace as the Hub; never publish this loopback listener.
  # The instance-owned hub-engine-daemon artifact is also what the installer
  # serves and what this supervisor keeps connected on the tailnet.
  case "$(uname -m)" in
    x86_64) engine_arch=amd64 ;;
    aarch64|arm64) engine_arch=arm64 ;;
    *) echo >&2 '[hub-engine-daemon] unsupported Hub link architecture'; exit 1 ;;
  esac
  engine_data=${AI_PROXY_HUB_DATA_DIR:-/app/server/data}
  engine_binary="$engine_data/hub-engine-daemon/hub-engine-daemon-linux-$engine_arch"
  if [ ! -x "$engine_binary" ] || [ -z "${HUB_ENGINE_LINK_BOOTSTRAP_ORIGIN:-}" ] || [ -z "${HUB_HEADSCALE_LOGIN_URL:-}" ]; then
    echo >&2 '[hub-engine-daemon] missing executable or managed Hub link origins'; exit 1
  fi
  export HUB_ENGINE_INSTANCE_ID_FILE=${HUB_ENGINE_INSTANCE_ID_FILE:-"$engine_data/hub-engine-daemon/hub-instance-id"}
  node -e 'require("/app/server/dist/engineInstance.js").engineInstanceConfig()' || exit 1
  export HUB_ENGINE_LINK_HUB_ID_FILE="$HUB_ENGINE_INSTANCE_ID_FILE"
  export HUB_ENGINE_LINK_BIND="127.0.0.1:$HUB_ENGINE_LINK_PORT"
  export HUB_ENGINE_LINK_STATE_DIR=${HUB_ENGINE_LINK_STATE_DIR:-"$engine_data/hub-engine-daemon/hub-link-state"}
  export HUB_ENGINE_LINK_HEADSCALE_ORIGIN="$HUB_HEADSCALE_LOGIN_URL"
  (
    if [ -n "${HUB_ENGINE_LINK_CA_FILE:-}" ]; then
      export SSL_CERT_FILE="$HUB_ENGINE_LINK_CA_FILE"
    fi
    while :; do
      # The bootstrap key may be removed after first admission. The link
      # then reconnects using only its persisted node identity.
      if [ -n "${HUB_ENGINE_LINK_JOIN_KEY_FILE:-}" ] && [ ! -f "$HUB_ENGINE_LINK_JOIN_KEY_FILE" ]; then
        unset HUB_ENGINE_LINK_JOIN_KEY_FILE
      fi
      "$engine_binary" hub-link
      sleep 5
    done
  ) &
fi
exec "$@"

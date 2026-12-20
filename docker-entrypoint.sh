#!/bin/sh
# Backup and rollback are handled by deployment workflows. Avoid creating a
# second full database copy on every container start.
if [ -n "${DEVICE_COMPAT_LINK_PORT:-}" ]; then
  # Same network namespace as the Hub; never publish this loopback listener.
  # The instance-owned Compat artifact is also what the installer serves.
  case "$(uname -m)" in
    x86_64) compat_arch=amd64 ;;
    aarch64|arm64) compat_arch=arm64 ;;
    *) echo >&2 '[compat] unsupported Hub link architecture'; exit 1 ;;
  esac
  compat_data=${AI_PROXY_HUB_DATA_DIR:-/app/server/data}
  compat_binary="$compat_data/compat/device-compat-linux-$compat_arch"
  if [ ! -x "$compat_binary" ] || [ -z "${COMPAT_LINK_BOOTSTRAP_ORIGIN:-}" ] || [ -z "${DEVICE_COMPAT_HEADSCALE_LOGIN_URL:-}" ]; then
    echo >&2 '[compat] missing executable or managed Hub link origins'; exit 1
  fi
  export DEVICE_COMPAT_INSTANCE_ID_FILE=${DEVICE_COMPAT_INSTANCE_ID_FILE:-"$compat_data/compat/hub-instance-id"}
  node -e 'require("/app/server/dist/compatLink.js").compatLinkConfig()' || exit 1
  export COMPAT_LINK_HUB_ID_FILE="$DEVICE_COMPAT_INSTANCE_ID_FILE"
  export COMPAT_LINK_BIND="127.0.0.1:$DEVICE_COMPAT_LINK_PORT"
  export COMPAT_LINK_STATE_DIR=${COMPAT_LINK_STATE_DIR:-"$compat_data/compat/hub-link-state"}
  export COMPAT_LINK_HEADSCALE_ORIGIN="$DEVICE_COMPAT_HEADSCALE_LOGIN_URL"
  (
    if [ -n "${COMPAT_LINK_CA_FILE:-}" ]; then
      export SSL_CERT_FILE="$COMPAT_LINK_CA_FILE"
    fi
    while :; do
      # The bootstrap key may be removed after first admission. The link
      # then reconnects using only its persisted node identity.
      if [ -n "${COMPAT_LINK_JOIN_KEY_FILE:-}" ] && [ ! -f "$COMPAT_LINK_JOIN_KEY_FILE" ]; then
        unset COMPAT_LINK_JOIN_KEY_FILE
      fi
      "$compat_binary" hub-link
      sleep 5
    done
  ) &
fi
exec "$@"

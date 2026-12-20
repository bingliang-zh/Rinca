#!/bin/sh
# Backup and rollback are handled by deployment workflows. Avoid creating a
# second full database copy on every container start.
if [ -n "${HUB_ENGINE_LINK_PORT:-}" ] && [ -z "${HUB_DEVICE_LISTEN_PORT:-}" ]; then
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
if [ -n "${HUB_DEVICE_LISTEN_PORT:-}" ]; then
  # Spec 63 mode binding: the auth-on device surface is served at the Hub's
  # tailnet dial address by this embedded-node ingress, which splices into
  # the Hub's dedicated loopback device listener. The Hub refuses the same
  # routes on its public listener for plain arrivals, so this process is the
  # only tailnet path to the device surface.
  case "$(uname -m)" in
    x86_64) ingress_arch=amd64 ;;
    aarch64|arm64) ingress_arch=arm64 ;;
    *) echo >&2 '[hub-ingress] unsupported Hub ingress architecture'; exit 1 ;;
  esac
  ingress_data=${AI_PROXY_HUB_DATA_DIR:-/app/server/data}
  ingress_binary="$ingress_data/hub-engine-daemon/hub-engine-daemon-linux-$ingress_arch"
  if [ ! -x "$ingress_binary" ] || [ -z "${HUB_HEADSCALE_LOGIN_URL:-}" ] || [ -z "${HUB_INGRESS_UPSTREAM:-}" ]     || [ -z "${HUB_INGRESS_CERT_FILE:-}" ] || [ -z "${HUB_INGRESS_KEY_FILE:-}" ]; then
    echo >&2 '[hub-ingress] missing executable, Headscale origin, upstream, or TLS keypair'; exit 1
  fi
  export HUB_ENGINE_INSTANCE_ID_FILE=${HUB_ENGINE_INSTANCE_ID_FILE:-"$ingress_data/hub-engine-daemon/hub-instance-id"}
  export HUB_INGRESS_STATE_DIR=${HUB_INGRESS_STATE_DIR:-"$ingress_data/hub-engine-daemon/hub-ingress-state"}
  # The Hub keeps exactly one tailnet node: when a local bridge is
  # configured, the ingress also carries the Hub→engine link on the same
  # node, and no separate hub-link process starts above.
  [ -n "${HUB_ENGINE_LINK_PORT:-}" ] && export HUB_ENGINE_LINK_BIND="127.0.0.1:$HUB_ENGINE_LINK_PORT"
  [ -n "${HUB_INGRESS_CA_FILE:-}" ] && export SSL_CERT_FILE="$HUB_INGRESS_CA_FILE"
  (
    while :; do
      if [ -n "${HUB_INGRESS_JOIN_KEY_FILE:-}" ] && [ ! -f "$HUB_INGRESS_JOIN_KEY_FILE" ]; then
        unset HUB_INGRESS_JOIN_KEY_FILE
      fi
      "$ingress_binary" hub-ingress
      sleep 5
    done
  ) &
fi
exec "$@"

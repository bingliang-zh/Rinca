#!/usr/bin/env bash
# These are Hub startup invariants, independent of device kind or lifecycle.
set -euo pipefail
source "$(dirname "$0")/fixtures/compat-lab/assert-invalid-network-mode.sh"
hub_image=${COMPAT_LAB_HUB_IMAGE:-compat-lab-hub:runtime}
# Auth-on cannot start with absent or partial Headscale configuration.
assert_invalid_network_mode "$hub_image"
assert_invalid_network_mode "$hub_image" \
  -e HUB_HEADSCALE_LOGIN_URL=https://compat-headscale.test:8443 -e HUB_HEADSCALE_API_URL=https://compat-headscale.test:8443
# Trusted LAN must reject leftover Headscale settings.
assert_invalid_network_mode "$hub_image" -e TRUSTED_LAN_MODE=1 -e HUB_HEADSCALE_LOGIN_URL=https://leftover.test:8443

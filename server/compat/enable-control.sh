# Injected by the authenticated Hub's scoped control authorization.
set -euo pipefail
umask 077
fail() { printf '%s\n' "$*" >&2; exit 1; }
: "${DEVICE_COMPAT_HUB_URL:?Use the Admin enable-control command}"
: "${DEVICE_COMPAT_CONTROL_GRANT:?Missing control authorization}"
[[ $(uname -s) == Linux ]] || fail 'Linux is required.'
case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; *) fail 'Unsupported architecture.' ;; esac
root="$HOME/.device-compat-managed"
[[ -d $root && ! -L $root && -f $root/runtime.env && ! -L $root/runtime.env && -x $root/device-compat ]] \
  || fail 'Existing managed Compat installation not found.'
[[ $(grep -c '^DEVICE_COMPAT_HOST=rebecca$' "$root/runtime.env") == 1 ]] || fail 'This command enables Rebecca control only.'
exec 9>"$root/install.lock"
flock -x 9
export DEVICE_COMPAT_PAIRINGS_DIR="$root/pairings"
# Read the original service configuration as data; do not execute it.
strata=$(awk '/^HARDWARE_CONTROL_STRATA_CONFIG=/{sub(/^HARDWARE_CONTROL_STRATA_CONFIG=/, ""); sub(/^"/, ""); sub(/"$/, ""); print; exit}' "$root/runtime.env")
[[ -n $strata ]] || fail 'Existing Strata configuration not found.'
scratch=$(mktemp "$root/.control-binary.XXXXXXXX")
config=$(mktemp "$root/.control-runtime.XXXXXXXX")
trap 'rm -f -- "$scratch" "$config"' EXIT
curl --proto '=https' -fsS --retry 2 --max-time 120 \
  "$DEVICE_COMPAT_HUB_URL/device-compat/control-binary?arch=$arch&token=$DEVICE_COMPAT_CONTROL_GRANT" -o "$scratch"
chmod 0700 "$scratch"
breeze=$(HARDWARE_CONTROL_ROLE=rebecca HARDWARE_CONTROL_STATE_FILE="$root/state/operation.json" \
  HARDWARE_CONTROL_STRATA_CONFIG="$strata" "$scratch" probe-rebecca-control)
[[ $breeze == 0 || $breeze == 1 ]] || fail 'Invalid control readiness result.'
"$scratch" control-check
awk -v breeze="$breeze" '
  /^DEVICE_COMPAT_STATIC_PROFILE=/ { next }
  /^HARDWARE_CONTROL_MANAGE_BREEZE_TTS=/ { next }
  { print }
  END {
    print "DEVICE_COMPAT_STATIC_PROFILE="
    print "HARDWARE_CONTROL_MANAGE_BREEZE_TTS=" breeze
  }
' "$root/runtime.env" > "$config"
if ! cmp -s "$scratch" "$root/device-compat" || ! cmp -s "$config" "$root/runtime.env"; then
  backup=$(mktemp -d "$root/.before-control.XXXXXXXX")
  cp -p -- "$root/device-compat" "$root/runtime.env" "$backup/"
  mv -f -- "$scratch" "$root/device-compat"
  mv -f -- "$config" "$root/runtime.env"
  if ! systemctl --user restart device-compat-managed.service; then
    cp -p -- "$backup/device-compat" "$backup/runtime.env" "$root/"
    systemctl --user restart device-compat-managed.service || true
    fail 'Could not restart Compat; restored its previous runtime.'
  fi
else
  systemctl --user start device-compat-managed.service
fi
# Only open the control handler after the shared, controllable runtime has
# been installed. An interrupted upgrade must not take inference offline.
"$root/device-compat" control-stage
"$root/device-compat" control-publish

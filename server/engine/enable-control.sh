# Injected by the authenticated Hub's scoped control authorization.
set -euo pipefail
umask 077
fail() { printf '%s\n' "$*" >&2; exit 1; }
: "${HUB_ENGINE_HUB_URL:?Use the Admin enable-control command}"
: "${HUB_ENGINE_CONTROL_GRANT:?Missing control authorization}"
[[ $(uname -s) == Linux ]] || fail 'Linux is required.'
case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; *) fail 'Unsupported architecture.' ;; esac
root="$HOME/.hub-engine-daemon-managed"
[[ -d $root && ! -L $root && -f $root/runtime.env && ! -L $root/runtime.env && -x $root/hub-engine-daemon ]] \
  || fail 'Existing managed Compat installation not found.'
[[ $(grep -c '^HUB_ENGINE_HOST=rebecca$' "$root/runtime.env") == 1 ]] || fail 'This command enables Rebecca control only.'
exec 9>"$root/install.lock"
flock -x 9
export HUB_ENGINE_PAIRINGS_DIR="$root/pairings"
# Read the original service configuration as data; do not execute it.
strata=$(awk '/^HARDWARE_CONTROL_STRATA_CONFIG=/{sub(/^HARDWARE_CONTROL_STRATA_CONFIG=/, ""); sub(/^"/, ""); sub(/"$/, ""); print; exit}' "$root/runtime.env")
[[ -n $strata ]] || fail 'Existing Strata configuration not found.'
scratch=$(mktemp "$root/.control-binary.XXXXXXXX")
config=$(mktemp "$root/.control-runtime.XXXXXXXX")
trap 'rm -f -- "$scratch" "$config"' EXIT
curl --proto '=https' -fsS --retry 2 --max-time 120 \
  "$HUB_ENGINE_HUB_URL/engine/control-binary?arch=$arch&token=$HUB_ENGINE_CONTROL_GRANT" -o "$scratch"
chmod 0700 "$scratch"
breeze=$(HARDWARE_CONTROL_ROLE=rebecca HARDWARE_CONTROL_STATE_FILE="$root/state/operation.json" \
  HARDWARE_CONTROL_STRATA_CONFIG="$strata" "$scratch" probe-rebecca-control)
[[ $breeze == 0 || $breeze == 1 ]] || fail 'Invalid control readiness result.'
"$scratch" control-check
awk -v breeze="$breeze" '
  /^HUB_ENGINE_STATIC_PROFILE=/ { next }
  /^HARDWARE_CONTROL_MANAGE_BREEZE_TTS=/ { next }
  { print }
  END {
    print "HUB_ENGINE_STATIC_PROFILE="
    print "HARDWARE_CONTROL_MANAGE_BREEZE_TTS=" breeze
  }
' "$root/runtime.env" > "$config"
if ! cmp -s "$scratch" "$root/hub-engine-daemon" || ! cmp -s "$config" "$root/runtime.env"; then
  backup=$(mktemp -d "$root/.before-control.XXXXXXXX")
  cp -p -- "$root/hub-engine-daemon" "$root/runtime.env" "$backup/"
  mv -f -- "$scratch" "$root/hub-engine-daemon"
  mv -f -- "$config" "$root/runtime.env"
  if ! systemctl --user restart hub-engine-daemon-managed.service; then
    cp -p -- "$backup/hub-engine-daemon" "$backup/runtime.env" "$root/"
    systemctl --user restart hub-engine-daemon-managed.service || true
    fail 'Could not restart Compat; restored its previous runtime.'
  fi
else
  systemctl --user start hub-engine-daemon-managed.service
fi
# Only open the control handler after the shared, controllable runtime has
# been installed. An interrupted upgrade must not take inference offline.
"$root/hub-engine-daemon" control-stage
"$root/hub-engine-daemon" control-publish

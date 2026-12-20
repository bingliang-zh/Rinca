# The Hub injects the authenticated pairing identity and one-time token above.
set -euo pipefail
umask 077
fail() { printf '%s\n' "$*" >&2; exit 1; }
: "${DEVICE_COMPAT_HUB_URL:?Use the command issued by Hub Admin}"
: "${DEVICE_COMPAT_HUB_INSTANCE_ID:?Missing Hub identity}"
: "${DEVICE_COMPAT_ENROLLMENT_ID:?Missing enrollment identity}"
: "${DEVICE_COMPAT_HEADSCALE_LOGIN_URL:?Missing Headscale origin}"
: "${DEVICE_COMPAT_ENROLL_TOKEN:?Missing installation token}"
[[ $(uname -s) == Linux ]] || fail 'Linux is required.'
for tool in curl systemctl loginctl flock; do command -v "$tool" >/dev/null || fail "$tool is required."; done
case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; *) fail 'Unsupported architecture.' ;; esac
[[ $DEVICE_COMPAT_HUB_INSTANCE_ID =~ ^[a-f0-9-]{36}$ && $DEVICE_COMPAT_ENROLLMENT_ID =~ ^[a-f0-9-]{36}$ ]] || fail 'Invalid managed pairing identity.'
binary_url="$DEVICE_COMPAT_HUB_URL/device-compat/binary?arch=$arch&token=$DEVICE_COMPAT_ENROLL_TOKEN"
# A saved installer could outlive its token. Recheck with the original Hub
# before modifying even local files or enabling the service.
curl --proto '=https' -fsS --head --max-time 15 "$binary_url" >/dev/null || fail 'The original enrollment is unavailable or no longer authorized.'
root="$HOME/.device-compat-managed"
pairings="$root/pairings"
binary="$root/device-compat"
unit_dir="$HOME/.config/systemd/user"
unit="$unit_dir/device-compat-managed.service"
[[ ! -L $root && ! -L $pairings && ! -L $unit ]] || fail 'Unexpected symlink in the managed Compat installation.'
mkdir -p "$root" "$pairings"
exec 9>"$root/install.lock"
flock -x 9
for incomplete in "$root"/.binary.*; do
  if [[ -f "$incomplete" && ! -L "$incomplete" ]]; then rm -f -- "$incomplete"; fi
done
if [[ $(systemctl --user show --property=LoadState --value device-compat.service) == loaded ]]; then
  fail 'Stop and retire the legacy Compat service before installing the managed shared runtime.'
fi
if [[ ! -f $binary ]]; then
  printf 'Fetching Compat for %s...\n' "$arch"
  scratch=$(mktemp "$root/.binary.XXXXXXXX")
  trap 'rm -f -- "$scratch"' EXIT
  curl --proto '=https' -fsS --retry 3 --max-time 120 \
    "$binary_url" -o "$scratch"
  chmod 0700 "$scratch"
  mv -f -- "$scratch" "$binary"
  trap - EXIT
fi

can_root() {
  local policy
  policy=$(LC_ALL=C sudo -n -k -ll "$@" 2>/dev/null) || return 1
  awk '/^Sudoers entry:/ { rules++ }
    /^[[:space:]]+RunAsUsers: (root|ALL)$/ { root++ }
    /^[[:space:]]+Options: !authenticate$/ { nopass++ }
    END { exit !(rules == 1 && root == 1 && nopass == 1) }' <<<"$policy"
}

runtime="$root/runtime-profile"
if [[ -f $runtime ]]; then
  { IFS= read -r profile && IFS= read -r control; } < "$runtime" || fail 'Invalid managed runtime checkpoint.'
  [[ -z ${DEVICE_COMPAT_HOST:-} || $profile == "$DEVICE_COMPAT_HOST" ]] || fail 'This runtime already uses a different engine family.'
  [[ -f "$root/runtime.env" && -f $unit ]] || fail 'The managed runtime checkpoint does not match the installed service.'
  saved_monitor_only=$(grep -c '^DEVICE_COMPAT_MONITOR_ONLY=1$' "$root/runtime.env" || true)
  [[ $saved_monitor_only == 0 || $saved_monitor_only == 1 ]] || fail 'Invalid monitor-only checkpoint.'
  [[ -z ${DEVICE_COMPAT_MONITOR_ONLY:-} || ${DEVICE_COMPAT_MONITOR_ONLY} == "$saved_monitor_only" ]] || fail 'This runtime already uses a different device capability.'
  export DEVICE_COMPAT_MONITOR_ONLY="$saved_monitor_only"
else
  [[ ${DEVICE_COMPAT_MONITOR_ONLY:-0} == 0 || ${DEVICE_COMPAT_MONITOR_ONLY:-0} == 1 ]] || fail 'Invalid monitor-only selection.'
  profile=${DEVICE_COMPAT_HOST:-}
  if [[ -z $profile ]]; then
    # Both detection paths inspect only the declared loopback model listeners.
    # An ambiguous match needs an explicit choice, never a guessed engine.
    rebecca=$(DEVICE_COMPAT_HOST=rebecca "$binary" discover 2>/dev/null || true)
    spark=$(DEVICE_COMPAT_HOST=spark "$binary" discover 2>/dev/null || true)
    if [[ -n $rebecca && -z $spark ]]; then profile=rebecca
    elif [[ -n $spark && -z $rebecca ]]; then profile=spark
    else
      {
        printf 'Device profile (rebecca or spark): ' >&3
        IFS= read -r -u 3 profile
      } 3<>/dev/tty || fail 'Set DEVICE_COMPAT_HOST to disambiguate the local engine.'
    fi
  fi
  case "$profile" in
    rebecca) role=rebecca; memory=host-only ;;
    spark) role=spark-head; memory=unified ;;
    *) fail 'Choose rebecca or spark.' ;;
  esac
  static=${DEVICE_COMPAT_STATIC_PROFILE:-}
  control=0
  breeze=0
  strata=${DEVICE_COMPAT_STRATA_CONFIG:-$HOME/Services/strata/strata-nvfp4-coexist.json}
  if [[ ${DEVICE_COMPAT_MONITOR_ONLY:-0} == 1 ]]; then
    [[ -z $static ]] || fail 'Monitor-only cannot have an inference profile.'
  elif [[ -z $static && $profile == spark ]]; then
    control=1
    for service in tensorfold-glm53.service tensorfold-dsv41.service; do
      if [[ $(systemctl show --property=LoadState --value "$service") != loaded ]] \
        || ! can_root /usr/bin/systemctl enable --now "$service" \
        || ! can_root /usr/bin/systemctl enable "$service" \
        || ! can_root /usr/bin/systemctl disable --now "$service"; then control=0; break; fi
    done
  elif [[ -z $static && $profile == rebecca ]]; then
    if breeze=$(HARDWARE_CONTROL_ROLE=rebecca HARDWARE_CONTROL_STATE_FILE="$root/state/operation.json" \
      HARDWARE_CONTROL_STRATA_CONFIG="$strata" "$binary" probe-rebecca-control); then
      control=1
    else
      breeze=0
      printf 'Continuing without mode control; the probe above explains what is missing.\n' >&2
    fi
  fi
  if [[ ${DEVICE_COMPAT_MONITOR_ONLY:-0} != 1 && $control == 0 && -z $static ]]; then
    static=$(DEVICE_COMPAT_HOST="$profile" "$binary" discover)
  fi
  export DEVICE_COMPAT_MONITOR_ONLY="${DEVICE_COMPAT_MONITOR_ONLY:-0}"
  [[ -z $static || $static =~ ^[a-z0-9][a-z0-9-]{0,63}$ ]] || fail 'Invalid fixed inference profile.'
  [[ $strata != *$'\n'* && $strata != *$'\r'* && $strata != *'"'* && $strata != *'\'* ]] || fail 'Invalid Strata config path.'
  mkdir -p "$unit_dir" "$root/state"
  cat > "$root/runtime.env.incomplete" <<ENV
DEVICE_COMPAT_HOST=$profile
DEVICE_COMPAT_MONITOR_ONLY=$DEVICE_COMPAT_MONITOR_ONLY
DEVICE_COMPAT_STATIC_PROFILE=$static
DEVICE_COMPAT_SKIP_BREEZE_RECONCILE=1
HARDWARE_CONTROL_ROLE=$role
HARDWARE_CONTROL_STATE_FILE="$root/state/operation.json"
HARDWARE_CONTROL_STRATA_CONFIG="$strata"
HARDWARE_CONTROL_MANAGE_BREEZE_TTS=$breeze
HARDWARE_MEMORY_ARCHITECTURE=$memory
ENV
  mv -f -- "$root/runtime.env.incomplete" "$root/runtime.env"
  cat > "$unit.incomplete" <<'UNIT'
[Unit]
Description=Compat shared inference, monitor and control runtime
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=%h/.device-compat-managed/runtime.env
Environment=DEVICE_COMPAT_PAIRINGS_DIR=%h/.device-compat-managed/pairings
ExecStart=%h/.device-compat-managed/device-compat
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
UNIT
  mv -f -- "$unit.incomplete" "$unit"
  printf '%s\n%s\n' "$profile" "$control" > "$runtime.incomplete"
  mv -f -- "$runtime.incomplete" "$runtime"
fi

login_user=$(id -un)
if [[ $(loginctl show-user "$login_user" --property=Linger --value) != yes ]]; then
  if ! sudo -n loginctl enable-linger "$login_user" 2>/dev/null; then
    sudo loginctl enable-linger "$login_user" </dev/tty || fail 'Authorize sudo to restore Compat after reboot.'
  fi
fi
export DEVICE_COMPAT_HUB_URL DEVICE_COMPAT_HUB_INSTANCE_ID DEVICE_COMPAT_ENROLLMENT_ID DEVICE_COMPAT_HEADSCALE_LOGIN_URL DEVICE_COMPAT_ENROLL_TOKEN
export DEVICE_COMPAT_HOST="$profile" DEVICE_COMPAT_CONTROL_AVAILABLE="$control" DEVICE_COMPAT_PAIRINGS_DIR="$pairings"
export DEVICE_COMPAT_DEVICE_NAME="${DEVICE_COMPAT_DEVICE_NAME:-$(hostname -s)}"
"$binary" managed-stage
systemctl --user daemon-reload
# --now starts an inactive service but does not restart an already active one.
systemctl --user enable --now device-compat-managed.service
"$binary" managed-enroll

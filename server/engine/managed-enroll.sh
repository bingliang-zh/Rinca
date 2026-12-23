# The Hub injects the authenticated pairing identity and one-time token above.
set -euo pipefail
umask 077
fail() { printf '%s\n' "$*" >&2; exit 1; }
: "${HUB_ENGINE_HUB_URL:?Use the command issued by Hub Admin}"
: "${HUB_ENGINE_HUB_INSTANCE_ID:?Missing Hub identity}"
: "${HUB_ENGINE_ENROLLMENT_ID:?Missing enrollment identity}"
: "${HUB_HEADSCALE_LOGIN_URL:?Missing Headscale origin}"
: "${HUB_ENGINE_ENROLL_TOKEN:?Missing installation token}"
# Preflight probes run before any download, prompt or filesystem change and
# report every unmet prerequisite at once, each with the original error and a
# concrete fix.
probe_failures=''
probe_add() { probe_failures+="$1"$'\n'; }
probe_run() { # probe_run <label> <advice> <command...>
  local label=$1 advice=$2 output status
  shift 2
  output=$("$@" 2>&1) && return 0
  status=$?
  probe_add "$label: $advice (original error: ${output:-command exited with status $status})"
}
probe_tool() { # probe_tool <tool> <advice>
  local tool=$1 advice=$2 path
  path=$(command -v "$tool" 2>&1) || probe_add "$tool is required: $advice (original error: ${path:-$tool not found on PATH})"
}
probe_report() {
  [[ -z $probe_failures ]] && return 0
  local line
  printf '%s\n' 'The engine installer stopped before downloading or changing anything. Unmet prerequisites:' >&2
  while IFS= read -r line; do
    [[ -n $line ]] && printf '  - %s\n' "$line" >&2
  done <<<"$probe_failures"
  exit 1
}
[[ $(uname -s) == Linux ]] || fail 'Linux is required (this is the managed engine-daemon installer).'
case "$(uname -m)" in x86_64) arch=amd64 ;; aarch64|arm64) arch=arm64 ;; *) fail 'Unsupported architecture: the Hub publishes linux amd64 and arm64 daemons.' ;; esac
probe_tool curl 'install the curl package (apt/dnf install curl, pacman -S curl) to reach the Hub'
probe_tool gzip 'install the gzip package to unpack the published daemon artifact'
probe_tool sha256sum 'install the coreutils package to verify the daemon download digest'
probe_tool od 'install the coreutils package to detect the gzip artifact header'
probe_tool systemctl 'install systemd; the daemon runs as a systemd user service'
probe_tool loginctl 'install systemd-logind to keep the daemon running after reboot'
probe_tool flock 'install the util-linux package to serialize installer runs'
if [[ ${HUB_ENGINE_ASSUME_SYSTEMD:-} != 1 ]]; then
  probe_run 'systemd user session' 'a running systemd user manager is required; check echo "$XDG_RUNTIME_DIR", restart the SSH login session, or after reboot run: loginctl enable-linger $(id -un)' systemctl --user show-environment
  login_user=$(id -un)
  if ! loginctl show-user "$login_user" --property=Linger --value >/dev/null 2>&1; then
    linger_error=$(loginctl show-user "$login_user" --property=Linger --value 2>&1)
    probe_add "systemd-logind session: the daemon runs as an always-on user service that survives logout and reboot (original error: ${linger_error:-loginctl could not report Linger for $login_user}) — log in via a systemd session (not a chroot or a container without systemd), or set XDG_RUNTIME_DIR"
  fi
  if [[ $EUID -ne 0 && ! -x /run/systemd/system && ! -d ${XDG_RUNTIME_DIR:-}/system && ! -d /run/user/$(id -u)/systemd ]]; then
    probe_add 'systemd is not running on this machine: the daemon needs a systemd system or user manager (original error: no /run/systemd/system directory and no user manager socket) — on WSL2 enable systemd in /etc/wsl.conf ([boot] systemd=true), or run the daemon on a host with systemd'
  fi
fi
if [[ ! -f $HOME/.hub-engine-daemon-managed/runtime-profile && ( -z ${HUB_ENGINE_HOST:-} || ( -z ${HUB_ENGINE_MONITOR_ONLY:-} && -z ${HUB_ENGINE_STATIC_PROFILE:-} ) ) ]]; then
  { : </dev/tty; } 2>/dev/null || probe_add 'interactive terminal: setup questions are asked on the controlling terminal; run this command from a terminal, or set HUB_ENGINE_HOST plus HUB_ENGINE_MONITOR_ONLY=1 (worker) or 0 (engine) for a non-interactive retry.'
fi
probe_report
[[ $HUB_ENGINE_HUB_INSTANCE_ID =~ ^[a-f0-9-]{36}$ && $HUB_ENGINE_ENROLLMENT_ID =~ ^[a-f0-9-]{36}$ ]] || fail 'Invalid managed pairing identity.'
binary_url="$HUB_ENGINE_HUB_URL/engine/binary?arch=$arch&token=$HUB_ENGINE_ENROLL_TOKEN"
# Recheck with the original Hub before modifying local files. This read-only
# check does not redeem the enrollment. Retry transient transport failures; they
# must not be reported as a consumed or unauthorized enrollment.
if ! preflight=$(curl --proto '=https' --silent --show-error --location --head \
  --retry 5 --retry-all-errors --retry-delay 2 --retry-max-time 60 --max-time 15 \
  --dump-header - --output /dev/null --write-out '%{http_code}' "$binary_url"); then
  fail 'Could not reach the original Hub to verify enrollment. This check is read-only and does not consume the token; retry this same command when connectivity returns.'
fi
enrollment_status=${preflight##*$'\n'}
case "$enrollment_status" in
  2??) ;;
  401|403) fail 'The Hub rejected this enrollment. Check whether it expired or was revoked.' ;;
  *) fail "The Hub could not verify enrollment (HTTP $enrollment_status). Retry this same command; this check does not consume the token." ;;
esac
# Reset on each HTTP response (redirects, proxy CONNECT, or retries).
artifact_sha=$(awk '{ sub(/\r$/, "") }
  /^HTTP\// { digest = "" }
  tolower($1) == "x-engine-artifact-sha256:" { digest = $2 }
  END { print digest }' <<<"$preflight")
[[ $artifact_sha =~ ^[0-9a-f]{64}$ ]] || fail 'The Hub did not publish a valid daemon download digest.'
root="$HOME/.hub-engine-daemon-managed"
pairings="$root/pairings"
binary="$root/hub-engine-daemon"
binary_revision="$root/daemon-artifact-sha256"
restart_pending="$root/daemon-restart-pending"
unit_dir="$HOME/.config/systemd/user"
unit="$unit_dir/hub-engine-daemon-managed.service"
[[ ! -L $root && ! -L $pairings && ! -L $unit && ! -L $binary && ! -L $binary_revision && ! -L $restart_pending ]] \
  || fail 'Unexpected symlink in the managed daemon installation.'
mkdir -p "$root" "$pairings"
exec 9>"$root/install.lock"
flock -x 9
for incomplete in "$root"/.binary.*; do
  if [[ -f "$incomplete" && ! -L "$incomplete" ]]; then rm -f -- "$incomplete"; fi
done
if [[ $(systemctl --user show --property=LoadState --value hub-engine-daemon.service) == loaded ]]; then
  fail 'Stop and retire the legacy device-compat service before installing the managed shared runtime.'
fi
installed_sha=
if [[ -f $binary_revision ]]; then IFS= read -r installed_sha < "$binary_revision" || true; fi
if [[ ! -x $binary || $installed_sha != "$artifact_sha" ]]; then
  printf 'Fetching hub-engine-daemon for %s...\n' "$arch"
  scratch=$(mktemp "$root/.binary.XXXXXXXX")
  trap 'rm -f -- "$scratch" "${unpacked:-}"' EXIT
  # Show a compact progress bar on the terminal while downloading the
  # architecture-specific binary; keep non-interactive logs quiet. curl's
  # progress meter is written to stderr and never contaminates the binary.
  if [[ -t 2 ]]; then
    curl --proto '=https' --fail --show-error --location --retry 5 --retry-all-errors \
      --retry-delay 2 --max-time 600 --continue-at - --progress-bar \
      "$binary_url" --output "$scratch"
  else
    curl --proto '=https' --fail --silent --show-error --location --retry 5 --retry-all-errors \
      --retry-delay 2 --max-time 600 --continue-at - \
      "$binary_url" --output "$scratch"
  fi
  downloaded_sha=$(sha256sum < "$scratch")
  [[ ${downloaded_sha%% *} == "$artifact_sha" ]] || fail 'The daemon download changed or is corrupt; retry the same enrollment command.'
  unpacked=$(mktemp "$root/.binary.XXXXXXXX")
  if [[ $(od -An -N2 -tx1 "$scratch" | tr -d '[:space:]') == 1f8b ]]; then
    gzip -dc "$scratch" > "$unpacked"
    rm -f -- "$scratch"
    scratch=$unpacked
  else
    rm -f -- "$unpacked"
  fi
  chmod 0700 "$scratch"
  # Record the restart before swapping so an interrupted installer cannot
  # mistake a still-running old process for the newly installed binary.
  if [[ -f $binary ]]; then touch "$restart_pending"; fi
  mv -f -- "$scratch" "$binary"
  revision_tmp=$(mktemp "$root/.binary.XXXXXXXX")
  printf '%s\n' "$artifact_sha" > "$revision_tmp"
  mv -f -- "$revision_tmp" "$binary_revision"
  trap - EXIT
else
  printf 'Using the hub-engine-daemon already installed for this release.\n'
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
  [[ -z ${HUB_ENGINE_HOST:-} || $profile == "$HUB_ENGINE_HOST" ]] || fail 'This runtime already uses a different engine family.'
  [[ -f "$root/runtime.env" && -f $unit ]] || fail 'The managed runtime checkpoint does not match the installed service.'
  saved_monitor_only=$(grep -c '^HUB_ENGINE_MONITOR_ONLY=1$' "$root/runtime.env" || true)
  [[ $saved_monitor_only == 0 || $saved_monitor_only == 1 ]] || fail 'Invalid monitor-only checkpoint.'
  [[ -z ${HUB_ENGINE_MONITOR_ONLY:-} || ${HUB_ENGINE_MONITOR_ONLY} == "$saved_monitor_only" ]] || fail 'This runtime already uses a different device capability.'
  export HUB_ENGINE_MONITOR_ONLY="$saved_monitor_only"
else
  # The installer comes through curl | bash; read choices from the terminal.
  if [[ -z ${HUB_ENGINE_MONITOR_ONLY:-} && -z ${HUB_ENGINE_STATIC_PROFILE:-} ]]; then
    if { true; } 3<>/dev/tty 2>/dev/null; then
      {
        printf 'Device usage: [1] Inference engine + monitoring  [2] Monitor only (worker) [1]: ' >&3
        IFS= read -r -u 3 usage || fail 'Setup cancelled; enrollment was not submitted.'
      } 3<>/dev/tty
      case "$usage" in
        ''|1) HUB_ENGINE_MONITOR_ONLY=0 ;;
        2) HUB_ENGINE_MONITOR_ONLY=1 ;;
        *) fail 'Choose 1 or 2 and retry the same enrollment command.' ;;
      esac
    fi
  fi
  [[ ${HUB_ENGINE_MONITOR_ONLY:-0} == 0 || ${HUB_ENGINE_MONITOR_ONLY:-0} == 1 ]] || fail 'Invalid monitor-only selection.'
  profile=${HUB_ENGINE_HOST:-}
  if [[ -z $profile && ${HUB_ENGINE_MONITOR_ONLY:-0} != 1 ]]; then
    # Full engine setup can infer the profile from the loopback listeners.
    rebecca=$(HUB_ENGINE_HOST=rebecca "$binary" discover 2>/dev/null || true)
    spark=$(HUB_ENGINE_HOST=spark "$binary" discover 2>/dev/null || true)
    if [[ -n $rebecca && -z $spark ]]; then profile=rebecca
    elif [[ -n $spark && -z $rebecca ]]; then profile=spark; fi
  fi
  if [[ -z $profile ]]; then
    {
      printf 'Device profile (rebecca or spark): ' >&3
      IFS= read -r -u 3 profile
    } 3<>/dev/tty || fail 'Choose the hardware profile on a terminal, or set HUB_ENGINE_HOST for non-interactive setup.'
  fi
  case "$profile" in
    rebecca) role=rebecca; memory=host-only ;;
    spark) role=spark-head; memory=unified ;;
    *) fail 'Choose rebecca or spark.' ;;
  esac
  static=${HUB_ENGINE_STATIC_PROFILE:-}
  control=0
  breeze=0
  strata=${HUB_ENGINE_STRATA_CONFIG:-$HOME/Services/strata/strata-nvfp4-coexist.json}
  if [[ ${HUB_ENGINE_MONITOR_ONLY:-0} == 1 ]]; then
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
  if [[ ${HUB_ENGINE_MONITOR_ONLY:-0} != 1 && $control == 0 && -z $static ]]; then
    static=$(HUB_ENGINE_HOST="$profile" "$binary" discover) \
      || fail 'No usable inference engine found. For a worker, retry the same command and choose Monitor only.'
  fi
  export HUB_ENGINE_MONITOR_ONLY="${HUB_ENGINE_MONITOR_ONLY:-0}"
  [[ -z $static || $static =~ ^[a-z0-9][a-z0-9-]{0,63}$ ]] || fail 'Invalid fixed inference profile.'
  [[ $strata != *$'\n'* && $strata != *$'\r'* && $strata != *'"'* && $strata != *'\'* ]] || fail 'Invalid Strata config path.'
  mkdir -p "$unit_dir" "$root/state"
  cat > "$root/runtime.env.incomplete" <<ENV
HUB_ENGINE_HOST=$profile
HUB_ENGINE_MONITOR_ONLY=$HUB_ENGINE_MONITOR_ONLY
HUB_ENGINE_STATIC_PROFILE=$static
HUB_ENGINE_SKIP_BREEZE_RECONCILE=1
HARDWARE_CONTROL_ROLE=$role
HARDWARE_CONTROL_STATE_FILE="$root/state/operation.json"
HARDWARE_CONTROL_STRATA_CONFIG="$strata"
HARDWARE_CONTROL_BASALT_CONFIG="${HUB_ENGINE_BASALT_CONFIG:-$HOME/Services/basalt/basalt_config.json}"
HARDWARE_CONTROL_MODES_FILE="${HUB_ENGINE_MODES_FILE:-$root/modes.json}"
HARDWARE_CONTROL_MANAGE_BREEZE_TTS=$breeze
HARDWARE_MEMORY_ARCHITECTURE=$memory
ENV
  mv -f -- "$root/runtime.env.incomplete" "$root/runtime.env"
  cat > "$unit.incomplete" <<'UNIT'
[Unit]
Description=hub-engine-daemon (data plane + dialer)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=%h/.hub-engine-daemon-managed/runtime.env
Environment=HUB_ENGINE_PAIRINGS_DIR=%h/.hub-engine-daemon-managed/pairings
ExecStart=%h/.hub-engine-daemon-managed/hub-engine-daemon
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
    sudo loginctl enable-linger "$login_user" </dev/tty || fail 'Authorize sudo to restore the daemon after reboot.'
  fi
fi
export HUB_ENGINE_HUB_URL HUB_ENGINE_HUB_INSTANCE_ID HUB_ENGINE_ENROLLMENT_ID HUB_HEADSCALE_LOGIN_URL HUB_ENGINE_ENROLL_TOKEN
export HUB_ENGINE_HOST="$profile" HUB_ENGINE_CONTROL_AVAILABLE="$control" HUB_ENGINE_PAIRINGS_DIR="$pairings"
export HUB_ENGINE_DEVICE_NAME="${HUB_ENGINE_DEVICE_NAME:-$(hostname -s)}"
"$binary" managed-stage
systemctl --user daemon-reload
# --now starts an inactive service but does not restart an already active one.
systemctl --user enable --now hub-engine-daemon-managed.service
if [[ -f $restart_pending ]]; then
  systemctl --user restart hub-engine-daemon-managed.service
  rm -f -- "$restart_pending"
fi
"$binary" managed-enroll
services_config="$HOME/.config/rinca/engine-services.json"
if [[ $HUB_ENGINE_MONITOR_ONLY != 1 && ! -e $services_config && ! -L $services_config ]]; then
  printf 'Service menu not configured: give your LLM assistant %s/engine/services/SKILL.md on this host to create %s.\n' "${HUB_ENGINE_HUB_URL%/}" "$services_config"
fi

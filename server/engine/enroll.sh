# The trusted-LAN (auth-off) engine installer. Spec 63 mode binding: this
# Hub runs zero tailnet — no Tailscale is installed, started, or queried
# anywhere here. The device serves its data plane on a LAN address and dials
# the Hub over the plain network. The Hub injects HUB_ENGINE_HUB_URL and
# HUB_ENGINE_ENROLL_TOKEN above.
set -euo pipefail
umask 077

fail() { echo "$*" >&2; exit 1; }
: "${HUB_ENGINE_HUB_URL:?Use the enrollment command supplied by the Hub.}"
: "${HUB_ENGINE_ENROLL_TOKEN:?Use the enrollment command supplied by the Hub.}"
[[ "$(uname -s)" == Linux ]] || fail 'Linux is required (this is the trusted-LAN engine installer).'
case "$(uname -m)" in
  x86_64) goarch=amd64 ;;
  aarch64|arm64) goarch=arm64 ;;
  *) fail 'Unsupported architecture: the Hub publishes linux amd64 and arm64 daemons.' ;;
esac

# Preflight probes run before any download or filesystem change and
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
probe_tool flock 'install util-linux to serialize engine installations'
probe_tool curl 'install the curl package (apt/dnf install curl, pacman -S curl) to reach the Hub'
probe_tool gzip 'install the gzip package to unpack the published daemon artifact'
probe_tool systemctl 'install systemd; the daemon runs as a systemd user service'
probe_tool loginctl 'install systemd-logind to keep the daemon running after reboot'
probe_tool openssl 'install the openssl package to fingerprint the enrollment for resume'
probe_tool od 'install the coreutils package to detect the gzip artifact header'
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
probe_report

# Serialize the LAN and managed installers even before a runtime exists.
exec 8<"$HOME"
flock -x 8
install_dir="$HOME/.hub-engine-daemon"
unit_dir="$HOME/.config/systemd/user"
unit_path="$unit_dir/hub-engine-daemon.service"
checkpoint="$install_dir/enrollment.pending"
proof_file="$install_dir/enrollment-proof"
fingerprint=$(printf '%s\n%s\n' "$HUB_ENGINE_HUB_URL" "$HUB_ENGINE_ENROLL_TOKEN" | openssl dgst -sha256)

fetch_binary() {
  local dest=$1
  printf 'Fetching the hub-engine-daemon binary (%s)...\n' "$goarch"
  curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 --max-time 600 \
    "$HUB_ENGINE_HUB_URL/engine/binary?arch=$goarch&token=$HUB_ENGINE_ENROLL_TOKEN" -o "$dest/download"
  if [[ $(od -An -N2 -tx1 "$dest/download" | tr -d '[:space:]') == 1f8b ]]; then
    gzip -dc "$dest/download" > "$dest/hub-engine-daemon"
    rm -f -- "$dest/download"
  else
    mv -- "$dest/download" "$dest/hub-engine-daemon"
  fi
  chmod 0700 "$dest/hub-engine-daemon"
}

finish_enrollment() {
  if ! HUB_ENGINE_HUB_URL="$HUB_ENGINE_HUB_URL" HUB_ENGINE_ENROLL_TOKEN="$HUB_ENGINE_ENROLL_TOKEN" \
    HUB_ENGINE_DEVICE_NAME="$device_name" \
    HUB_ENGINE_MONITOR_ONLY="$monitor_only" HUB_ENGINE_PUBLIC_URL="$data_plane" \
    HUB_ENGINE_ENROLL_PROOF_FILE="$proof_file" HUB_ENGINE_TOKEN_FILE="$install_dir/data-token" \
    HUB_ENGINE_ENROLL_STATE_FILE="$install_dir/enrollment.json" "$install_dir/hub-engine-daemon" enroll; then
    fail 'Enrollment did not finish locally. Retry the original command on this host; keep the local enrollment state.'
  fi
  rm -f -- "$checkpoint" "$proof_file"
}

print_services_hint() {
  local config="$HOME/.config/rinca/engine-services.json"
  if [[ $monitor_only != 1 && ! -e $config && ! -L $config ]]; then
    printf 'Optional display name: set deviceName in %s.\n' "$config"
    printf 'Service menu not configured: give your LLM assistant %s/engine/services/SKILL.md on this host to create %s.\n' "${HUB_ENGINE_HUB_URL%/}" "$config"
  fi
}

for path in "$install_dir" "$unit_path" "$install_dir/hub-engine-daemon" "$install_dir/hub-engine-daemon.env" "$checkpoint" "$proof_file" "$install_dir/enrollment.json"; do
  [[ ! -L $path ]] || fail "Unexpected symlink: $path; inspect before retrying."
done
if [[ -f $checkpoint && -s $proof_file && -x $install_dir/hub-engine-daemon && -f $unit_path ]]; then
  {
    IFS= read -r previous_fingerprint && IFS= read -r _reserved && IFS= read -r monitor_only &&
      IFS= read -r device_name && IFS= read -r data_plane
  } < "$checkpoint" || fail 'Invalid pending enrollment checkpoint.'
  if [[ $previous_fingerprint == "$fingerprint" ]]; then
    systemctl --user enable --now hub-engine-daemon.service
    finish_enrollment
    printf 'hub-engine-daemon LAN enrollment completed.\n'
    print_services_hint
    exit 0
  fi
  [[ $HUB_ENGINE_ENROLL_TOKEN =~ ^[A-Za-z0-9_-]{43}$ ]] || fail 'Pending enrollment preserved. Retry its original command or generate a fresh one in Admin → Engine Enrollment.'
  grep -Fxq "HUB_ENGINE_HUB_URL=$HUB_ENGINE_HUB_URL" "$install_dir/hub-engine-daemon.env" || fail 'A different Hub enrollment is pending; retry its original command first.'
fi

managed="$HOME/.hub-engine-daemon-managed"
monitor_only=${HUB_ENGINE_MONITOR_ONLY:-0}
if [[ -f $install_dir/hub-engine-daemon.env ]] && grep -qx 'HUB_ENGINE_MONITOR_ONLY=1' "$install_dir/hub-engine-daemon.env"; then
  monitor_only=1
fi
[[ $monitor_only == 0 || $monitor_only == 1 ]] || fail 'Invalid monitor-only selection.'
memory=${HARDWARE_MEMORY_ARCHITECTURE:-}
[[ -z $memory || $memory == host-only || $memory == unified ]] || fail 'Invalid HARDWARE_MEMORY_ARCHITECTURE.'

# The data plane is reachable on whichever network the deployment trusts:
# an RFC 1918 address of this machine's LAN. The operator pins it with
# HUB_ENGINE_LAN_ADDRESS; otherwise it is the source address of the route to
# the Hub, which is the interface the Hub will reach back over.
is_lan_ipv4() {
  local a b
  IFS=. read -r a b _ < <(printf '%s\n' "$1")
  [[ $a == 10 || ( $a == 192 && $b == 168 ) || ( $a == 172 && $b =~ ^(1[6-9]|2[0-9]|3[01])$ ) ]] \
    && [[ $1 =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]]
}
lan_address=
if [[ $monitor_only != 1 ]]; then
  lan_address=${HUB_ENGINE_LAN_ADDRESS:-}
  if [[ -z $lan_address ]]; then
    hub_host=${HUB_ENGINE_HUB_URL#*://}; hub_host=${hub_host%%/*}; hub_host=${hub_host%%:*}
    # `ip route get` takes a prefix, never a hostname: real iproute2 exits
    # with "any valid prefix is expected" for a DNS name.
    # Resolve the Hub to an IPv4 first, then ask the kernel for
    # the source address of the route back.
    hub_ip=$hub_host
    [[ $hub_ip =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] \
      || hub_ip=$(getent ahostsv4 "$hub_host" 2>/dev/null | awk '{print $1; exit}' || true)
    lan_address=$(ip route get "$hub_ip" 2>/dev/null | sed -n 's/.*src \([0-9.]*\).*/\1/p' | head -n1) || true
    is_lan_ipv4 "$lan_address" \
      || fail "No RFC 1918 LAN route to Hub $hub_host (resolved to: ${hub_ip:-unresolved}; route source found: ${lan_address:-none}). List this host's addresses with 'ip -4 -br addr', then rerun the same command with HUB_ENGINE_LAN_ADDRESS=<the LAN address> exported (an auth-off Hub trusts the LAN)."
  fi
  is_lan_ipv4 "$lan_address" \
    || fail 'No RFC 1918 LAN address for the data plane; set HUB_ENGINE_LAN_ADDRESS (an auth-off Hub trusts the LAN).'
fi


default_name=$(hostname -s) && [[ -n "$default_name" ]] || fail 'Unable to determine the hostname.'
systemctl --user show-environment >/dev/null || fail 'A running systemd user manager is required.'

device_name=${HUB_ENGINE_DEVICE_NAME:-$default_name}
[[ "$device_name" == *[![:space:]]* ]] || device_name=$default_name
[[ $device_name != *$'\n'* && $device_name != *$'\r'* ]] || fail 'Device name must fit on one line.'

attach_lan() {
  local root=$1 service=$2 settings=$3
  [[ ! -L $root && ! -L $settings && -f $settings && ! -L $root/hub-engine-daemon && -x $root/hub-engine-daemon ]] || fail "Inspect $settings and $root/hub-engine-daemon before retrying; registrations preserved."
  if grep -qx 'HUB_ENGINE_MONITOR_ONLY=1' "$settings"; then monitor_only=1; fi
  systemctl --user enable --now "$service"
  HUB_ENGINE_MONITOR_ONLY="$monitor_only" HUB_ENGINE_LAN_ADDRESS="$lan_address" HUB_ENGINE_DEVICE_NAME="$device_name" \
    HUB_ENGINE_HUB_URL="$HUB_ENGINE_HUB_URL" HUB_ENGINE_ENROLL_TOKEN="$HUB_ENGINE_ENROLL_TOKEN" \
    "$root/hub-engine-daemon" lan-enroll || fail "Check systemctl --user status $service; run $root/hub-engine-daemon hubs and retry the Hub command."
  print_services_hint
  exit 0
}

# Never remove an installation containing any other pairing. Older plain
# installations need a binary upgrade, not replacement of their state.
if [[ -e $install_dir/enrollment.json || -d $install_dir/lan-pairings || -n $(ls -A "$install_dir/pairings" 2>/dev/null || true) ]]; then
  [[ -f $unit_path ]] || fail "Missing $unit_path; restore the unit from backup before retrying. Pairings preserved."
  if [[ ! -f $install_dir/lan-runtime-v1 ]]; then
    scratch=$(mktemp -d "$install_dir/.upgrade.XXXXXX")
    trap 'rm -rf -- "$scratch"' EXIT
    fetch_binary "$scratch"
    cp -p "$install_dir/hub-engine-daemon" "$scratch/previous"
    mv "$scratch/hub-engine-daemon" "$install_dir/hub-engine-daemon"
    if ! systemctl --user restart hub-engine-daemon.service; then
      mv "$scratch/previous" "$install_dir/hub-engine-daemon"
      systemctl --user restart hub-engine-daemon.service
      fail 'Daemon upgrade failed; restored previous binary.'
    fi
    mv "$scratch/previous" "$install_dir/hub-engine-daemon.previous"
  fi
  attach_lan "$install_dir" hub-engine-daemon.service "$install_dir/hub-engine-daemon.env"
fi

backup=''
staged=''
if [[ -e $install_dir || -e $unit_path ]]; then
  # No registration survived. Preserve even incomplete state for rollback.
  [[ ! -e $unit_path ]] || grep -Fxq 'ExecStart=%h/.hub-engine-daemon/hub-engine-daemon' "$unit_path" || fail "Unrecognized unit: inspect systemctl --user cat hub-engine-daemon.service before retrying."
  backup=$(mktemp -d "$HOME/.hub-engine-recovery.XXXXXXXX")
  # A temporary network failure or invalid token must not stop the old unit.
  if [[ ! -f $managed/lan-runtime-v1 || ! -f $unit_dir/hub-engine-daemon-managed.service ]]; then
    fetch_binary "$backup"
    staged="$backup/hub-engine-daemon"
  fi
  if [[ -f $unit_path ]]; then
    systemctl --user disable --now hub-engine-daemon.service
    mv "$unit_path" "$backup/"
    systemctl --user daemon-reload
  fi
  if [[ -d $install_dir ]]; then mv "$install_dir" "$backup/installation"; fi
  printf 'Saved unregistered installation in %s; reinstalling.\n' "$backup"
fi
# Old managed-only daemons have no LAN slot support. Leave them running
# untouched instead of replacing their executable from a different Hub.
if [[ -f $unit_dir/hub-engine-daemon-managed.service && -f $managed/lan-runtime-v1 ]]; then
  attach_lan "$managed" hub-engine-daemon-managed.service "$managed/runtime.env"
fi
mkdir "$install_dir" || fail "Cannot create $install_dir; inspect its owner and permissions."
unit_installed=0
linger_enabled=0
login_user=$(id -un)
cleanup() {
  if [[ "$unit_installed" == 1 ]]; then
    systemctl --user disable --now hub-engine-daemon.service >/dev/null 2>&1 || true
    rm -f -- "$unit_path"
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  rm -rf -- "$install_dir"
  if [[ -n $backup ]]; then
    if [[ -d $backup/installation ]]; then mv "$backup/installation" "$install_dir"; fi
    if [[ -f $backup/hub-engine-daemon.service ]]; then
      mv "$backup/hub-engine-daemon.service" "$unit_path"
      systemctl --user daemon-reload
      systemctl --user enable --now hub-engine-daemon.service
    fi
  fi
  if [[ "$linger_enabled" == 1 ]]; then sudo -n loginctl disable-linger "$login_user" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

if [[ -n $staged ]]; then mv "$staged" "$install_dir/hub-engine-daemon"; else fetch_binary "$install_dir"; fi
data_plane=${lan_address:+"http://$lan_address:8192"}
data_token=$(openssl rand -hex 32)
printf '%s\n' "$data_token" > "$install_dir/data-token"
# The dialer must reconnect after reboot; the stored device token outlives
# the login session.
linger=$(loginctl show-user "$login_user" --property=Linger --value) || fail 'Could not check whether the daemon will be started after reboot.'
if [[ $linger != yes ]]; then
  sudo -n loginctl enable-linger "$login_user" || fail 'Could not enable reboot recovery for the daemon.'
  linger_enabled=1
fi
mkdir -p "$install_dir/state" "$unit_dir"

cat > "$install_dir/hub-engine-daemon.env" <<ENV
HUB_ENGINE_MONITOR_ONLY=$monitor_only
HUB_ENGINE_PORT=8192
HUB_ENGINE_BIND=${lan_address:-127.0.0.1}
HUB_ENGINE_HUB_URL=$HUB_ENGINE_HUB_URL
HUB_ENGINE_TOKEN_FILE=$install_dir/data-token
HUB_ENGINE_ENROLL_STATE_FILE=$install_dir/enrollment.json
HARDWARE_MEMORY_ARCHITECTURE=$memory
ENV

unit_installed=1
cat > "$unit_path" <<'UNIT'
[Unit]
Description=hub-engine-daemon (data plane + dialer)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=%h/.hub-engine-daemon/hub-engine-daemon.env
ExecStart=%h/.hub-engine-daemon/hub-engine-daemon
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now hub-engine-daemon.service

# Verify the authenticated listener before redeem, even on a new host where
# no service has been configured or started yet.
ready=1
if [[ $monitor_only != 1 ]]; then
  ready=0
  for ((attempt=0; attempt<30; attempt++)); do
    if curl --noproxy '*' -fsS --max-time 2 -H "Authorization: Bearer $data_token" \
      "$data_plane/ready" >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 1
  done
fi
if [[ "$ready" != 1 ]]; then
  journalctl --user -u hub-engine-daemon -n 20 --no-pager >&2 || true
  fail 'The hub-engine-daemon listener did not become ready; enrollment was not submitted.'
fi

# Do not remove the installation after submitting the redeem: the Hub may
# commit even if the reply is lost. Save the exact inputs before the request.
openssl rand -base64 32 | tr '/+' '_-' | tr -d '=' > "$proof_file"
# Preserve the reserved second line so interrupted legacy installs can resume.
printf '%s\n' "$fingerprint" '' "$monitor_only" "$device_name" "$data_plane" > "$checkpoint.tmp"
mv -- "$checkpoint.tmp" "$checkpoint"
trap - EXIT
finish_enrollment
if [[ $monitor_only == 1 ]]; then
  printf 'hub-engine-daemon is enrolled on the LAN as a monitor-only device.\n'
else
  printf 'hub-engine-daemon is enrolled and running on %s.\n' "$data_plane"
fi
print_services_hint

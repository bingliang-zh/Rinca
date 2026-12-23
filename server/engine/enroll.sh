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
# A pending checkpoint replays the original answers without prompting.
if [[ -z ${HUB_ENGINE_HOST:-} && ! -f $HOME/.hub-engine-daemon/enrollment.pending ]] && ! { : </dev/tty; } 2>/dev/null; then
  probe_add 'interactive terminal: the device profile is chosen on the controlling terminal; run this command from a terminal, or set HUB_ENGINE_HOST (rebecca or spark) and HUB_ENGINE_MONITOR_ONLY (1 or 0) for a non-interactive retry.'
fi
probe_report

# The installer source arrives on stdin via curl | bash; take answers from the terminal.
prompt_on_terminal() {
  # Scope the terminal FD to the prompt. Suppress only the error opening /dev/tty.
  {
    {
      printf '%s' "$1" >&3
      IFS= read -r -u 3 "$2" || fail 'Setup cancelled; enrollment was not submitted.'
    } 3<>/dev/tty 2>&4
  } 4>&2 2>/dev/null
}

install_dir="$HOME/.hub-engine-daemon"
unit_dir="$HOME/.config/systemd/user"
unit_path="$unit_dir/hub-engine-daemon.service"
checkpoint="$install_dir/enrollment.pending"
proof_file="$install_dir/enrollment-proof"
fingerprint=$(printf '%s\n%s\n' "$HUB_ENGINE_HUB_URL" "$HUB_ENGINE_ENROLL_TOKEN" | openssl dgst -sha256)

finish_enrollment() {
  if ! HUB_ENGINE_HUB_URL="$HUB_ENGINE_HUB_URL" HUB_ENGINE_ENROLL_TOKEN="$HUB_ENGINE_ENROLL_TOKEN" \
    HUB_ENGINE_DEVICE_NAME="$device_name" HUB_ENGINE_HOST="$profile" \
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
    printf 'Service menu not configured: give your LLM assistant %s/engine/services/SKILL.md on this host to create %s.\n' "${HUB_ENGINE_HUB_URL%/}" "$config"
  fi
}

if [[ ! -L $install_dir && -f $checkpoint && ! -L $checkpoint && ! -L $proof_file && -s $proof_file && -x $install_dir/hub-engine-daemon && ! -L $unit_path && -f $unit_path ]]; then
  {
    IFS= read -r previous_fingerprint && IFS= read -r profile && IFS= read -r monitor_only &&
      IFS= read -r device_name && IFS= read -r data_plane
  } < "$checkpoint" || fail 'Invalid pending enrollment checkpoint.'
  [[ $previous_fingerprint == "$fingerprint" ]] || fail 'A LAN enrollment is pending; retry its original Hub command.'
  systemctl --user enable --now hub-engine-daemon.service
  finish_enrollment
  printf 'hub-engine-daemon LAN enrollment completed.\n'
  print_services_hint
  exit 0
fi

monitor_only=${HUB_ENGINE_MONITOR_ONLY:-}
if [[ -z $monitor_only && -z ${HUB_ENGINE_STATIC_PROFILE:-} ]]; then
  if prompt_on_terminal 'Device usage: [1] Inference engine + monitoring  [2] Monitor only (worker) [1]: ' usage; then
    case "$usage" in
      ''|1) monitor_only=0 ;;
      2) monitor_only=1 ;;
      *) fail 'Choose 1 or 2 and retry the same enrollment command.' ;;
    esac
  fi
fi
monitor_only=${monitor_only:-0}
[[ $monitor_only == 0 || $monitor_only == 1 ]] || fail 'Invalid monitor-only selection.'
profile=${HUB_ENGINE_HOST:-}
if [[ -z "$profile" ]]; then
  prompt_on_terminal 'Device profile (rebecca or spark): ' profile \
    || fail 'Set HUB_ENGINE_HOST to rebecca or spark for non-interactive setup.'
fi
strata_config=${HUB_ENGINE_STRATA_CONFIG:-$HOME/Services/strata/strata-nvfp4-coexist.json}
static_profile=${HUB_ENGINE_STATIC_PROFILE:-}
case "$profile" in
  rebecca)
    # No config file is required at enrollment: the mode catalog lives in the
    # modes file (HUB_ENGINE_MODES_FILE, optional), the Basalt facts follow
    # the running engine, and the controller tolerates absent files.
    role=rebecca; memory=host-only; breeze=1 ;;
  spark)
    role=spark-head; memory=unified; breeze=0
    [[ $monitor_only == 1 ]] || command -v sudo >/dev/null || fail 'Spark control requires sudo.' ;;
  *) fail 'Unsupported device profile. Choose rebecca or spark.' ;;
esac

allows_unattended_root_command() {
  local policy
  policy=$(LC_ALL=C sudo -n -k -ll "$@" 2>/dev/null) || return 1
  # A short sudo -l success also covers password-required rules. Be
  # conservative about other policy plugins and conflicting rule matches.
  awk '/^Sudoers entry:/ { rules++ }
       /^[[:space:]]+RunAsUsers: (root|ALL)$/ { root++ }
       /^[[:space:]]+Options: !authenticate$/ { nopass++ }
       END { exit !(rules == 1 && root == 1 && nopass == 1) }' <<<"$policy"
}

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
    # with "any valid prefix is expected" for a DNS name (rebecca enrollment
    # regression). Resolve the Hub to an IPv4 first, then ask the kernel for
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

control_available=

default_name=$(hostname -s) && [[ -n "$default_name" ]] || fail 'Unable to determine the hostname.'
systemctl --user show-environment >/dev/null || fail 'A running systemd user manager is required.'

[[ ! -e "$unit_path" && ! -L "$unit_path" && ! -e "$install_dir" && ! -L "$install_dir" ]] \
  || fail 'Existing hub-engine-daemon installation; use the enrollment CLI instead.'

device_name=${HUB_ENGINE_DEVICE_NAME:-}
if [[ -z "$device_name" ]]; then
  prompt_on_terminal "Device name [$default_name]: " device_name || device_name=$default_name
fi
[[ "$device_name" == *[![:space:]]* ]] || device_name=$default_name
[[ $device_name != *$'\n'* && $device_name != *$'\r'* ]] || fail 'Device name must fit on one line.'

mkdir "$install_dir" || fail 'Existing hub-engine-daemon directory; use the enrollment CLI instead.'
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
  if [[ "$linger_enabled" == 1 ]]; then sudo -n loginctl disable-linger "$login_user" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

printf 'Fetching the hub-engine-daemon binary (%s)...\n' "$goarch"
curl -fsSL --retry 5 --retry-all-errors --retry-delay 2 --max-time 600 \
  "$HUB_ENGINE_HUB_URL/engine/binary?arch=$goarch&token=$HUB_ENGINE_ENROLL_TOKEN" -o "$install_dir/download"
# Detect gzip by its header, not by successful decompression: a damaged gzip
# must fail installation instead of being marked executable as a raw binary.
if [[ $(od -An -N2 -tx1 "$install_dir/download" | tr -d '[:space:]') == 1f8b ]]; then
  gzip -dc "$install_dir/download" > "$install_dir/hub-engine-daemon"
  rm -f -- "$install_dir/download"
else
  mv -- "$install_dir/download" "$install_dir/hub-engine-daemon"
fi
chmod 0700 "$install_dir/hub-engine-daemon"
# Probe local control capability with the fresh binary. The Spark probes check
# the commands they need without using cached sudo authorization and never
# change a mode during onboarding. The Hub enables mode control only when
# the enrolled daemon reports the capability (spec 63).
if [[ $monitor_only != 1 ]]; then
  if [[ $profile == spark && -z $static_profile ]]; then
    control_available=yes
    for unit in tensorfold-glm53.service tensorfold-dsv41.service; do
      if [[ $(systemctl show --property=LoadState --value "$unit") != loaded ]] \
        || ! allows_unattended_root_command /usr/bin/systemctl enable --now "$unit" \
        || ! allows_unattended_root_command /usr/bin/systemctl enable "$unit" \
        || ! allows_unattended_root_command /usr/bin/systemctl disable --now "$unit"; then
        control_available=
        break
      fi
    done
  fi
  if [[ $profile == rebecca && -z $static_profile ]]; then
    if breeze=$(HARDWARE_CONTROL_ROLE=rebecca HARDWARE_CONTROL_STATE_FILE="$install_dir/state/operation.json" \
      HARDWARE_CONTROL_STRATA_CONFIG="$strata_config" "$install_dir/hub-engine-daemon" probe-rebecca-control); then
      control_available=yes
    else
      breeze=0
      printf 'Continuing without mode control; the probe above explains what is missing.\n' >&2
    fi
  fi
  if [[ -z $control_available && -z $static_profile ]]; then
    static_profile=$(HUB_ENGINE_HOST="$profile" "$install_dir/hub-engine-daemon" discover) \
      || fail 'No usable inference engine found. For a worker, retry the same command and choose Monitor only.'
  fi
  [[ -z $static_profile || $static_profile =~ ^[a-z0-9][a-z0-9-]{0,63}$ ]] || fail 'Invalid static inference profile.'
fi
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
HUB_ENGINE_HOST=$profile
HUB_ENGINE_MONITOR_ONLY=$monitor_only
HUB_ENGINE_STATIC_PROFILE=$static_profile
HUB_ENGINE_PORT=8192
HUB_ENGINE_BIND=${lan_address:-127.0.0.1}
HUB_ENGINE_HUB_URL=$HUB_ENGINE_HUB_URL
HUB_ENGINE_TOKEN_FILE=$install_dir/data-token
HUB_ENGINE_ENROLL_STATE_FILE=$install_dir/enrollment.json
HARDWARE_CONTROL_ROLE=$role
HARDWARE_CONTROL_STATE_FILE=$install_dir/state/operation.json
HARDWARE_CONTROL_STRATA_CONFIG=$strata_config
HARDWARE_CONTROL_BASALT_CONFIG=${HUB_ENGINE_BASALT_CONFIG:-$HOME/Services/basalt/basalt_config.json}
HARDWARE_CONTROL_MODES_FILE=${HUB_ENGINE_MODES_FILE:-$install_dir/modes.json}
HARDWARE_CONTROL_MANAGE_BREEZE_TTS=$breeze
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

# Confirm the exact inference credential works and the engine profile is ready
# before spending a single-use token or creating any Hub records. Monitor-only
# devices serve no data plane, so there is nothing to probe locally.
ready=1
if [[ $monitor_only != 1 ]]; then
  ready=0
  for ((attempt=0; attempt<30; attempt++)); do
    if curl --noproxy '*' -fsS --max-time 2 -H "Authorization: Bearer $data_token" \
      "$data_plane/models" >/dev/null 2>&1 \
      && curl --noproxy '*' -fsS --max-time 2 -H "Authorization: Bearer $data_token" "$data_plane/metrics" >/dev/null 2>&1; then
      ready=1
      break
    fi
    sleep 1
  done
fi
if [[ "$ready" != 1 ]]; then
  journalctl --user -u hub-engine-daemon -n 20 --no-pager >&2 || true
  fail 'The hub-engine-daemon listener or engine profile did not become ready; enrollment was not submitted.'
fi

# Do not remove the installation after submitting the redeem: the Hub may
# commit even if the reply is lost. Save the exact inputs before the request.
openssl rand -base64 32 | tr '/+' '_-' | tr -d '=' > "$proof_file"
printf '%s\n' "$fingerprint" "$profile" "$monitor_only" "$device_name" "$data_plane" > "$checkpoint.tmp"
mv -- "$checkpoint.tmp" "$checkpoint"
trap - EXIT
finish_enrollment
if [[ $monitor_only == 1 ]]; then
  printf 'hub-engine-daemon is enrolled on the LAN as a monitor-only device.\n'
else
  printf 'hub-engine-daemon is enrolled and running on %s.\n' "$data_plane"
fi
if [[ -n $control_available ]]; then
  printf 'Control is available once the daemon connects to the Hub.\n'
fi
print_services_hint

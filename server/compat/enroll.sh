# The Hub injects DEVICE_COMPAT_HUB_URL and DEVICE_COMPAT_ENROLL_TOKEN above.
set -euo pipefail
umask 077

fail() { echo "$*" >&2; exit 1; }
: "${DEVICE_COMPAT_HUB_URL:?Use the enrollment command supplied by the Hub.}"
: "${DEVICE_COMPAT_ENROLL_TOKEN:?Use the enrollment command supplied by the Hub.}"
[[ "$(uname -s)" == Linux ]] || fail 'Linux is required.'
for tool in curl systemctl openssl; do
  command -v "$tool" >/dev/null || fail "$tool is required."
done
case "$(uname -m)" in
  x86_64) goarch=amd64 ;;
  aarch64|arm64) goarch=arm64 ;;
  *) fail 'Unsupported architecture.' ;;
esac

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

headscale_login=${DEVICE_COMPAT_HEADSCALE_LOGIN_URL:-}
install_dir="$HOME/.device-compat"
unit_dir="$HOME/.config/systemd/user"
unit_path="$unit_dir/device-compat.service"
checkpoint="$install_dir/.onboarding-pending"

onboarding_fingerprint() {
  printf '%s\0%s\0%s' "$DEVICE_COMPAT_HUB_URL" "$headscale_login" "$DEVICE_COMPAT_ENROLL_TOKEN" | openssl dgst -sha256
}

finish_onboarding() {
  DEVICE_COMPAT_HUB_URL="$DEVICE_COMPAT_HUB_URL" DEVICE_COMPAT_ENROLL_TOKEN="$DEVICE_COMPAT_ENROLL_TOKEN" \
    DEVICE_COMPAT_DEVICE_NAME="$device_name" DEVICE_COMPAT_HOST="$profile" DEVICE_COMPAT_PUBLIC_URL="$data_plane" \
    DEVICE_COMPAT_TOKEN_FILE="$install_dir/data-token" DEVICE_COMPAT_ENROLL_STATE_FILE="$install_dir/enrollment.json" \
    DEVICE_COMPAT_MONITOR_TOKEN_FILE="$monitor_file" DEVICE_COMPAT_CONTROL_TOKEN_FILE="$control_file" \
    "$install_dir/device-compat" enroll
}

if [[ -n "$headscale_login" && -f "$checkpoint" && ! -L "$checkpoint" ]]; then
  {
    IFS= read -r saved_fingerprint && IFS= read -r profile && IFS= read -r device_name && IFS= read -r address && IFS= read -r control_flag
  } < "$checkpoint" || fail 'Invalid onboarding checkpoint.'
  [[ $saved_fingerprint == "$(onboarding_fingerprint)" ]] || fail 'Resume with the original Hub onboarding command.'
  if [[ $(tailscale ip -4) != "$address" ]] || ! tailscale debug prefs | EXPECTED_HEADSCALE="$headscale_login" awk '
    /^[[:space:]]*"ControlURL"[[:space:]]*:/ {
      sub(/^[[:space:]]*"ControlURL"[[:space:]]*:[[:space:]]*"/, "")
      sub(/"[[:space:]]*,?[[:space:]]*$/, "")
      if ($0 == ENVIRON["EXPECTED_HEADSCALE"]) matched = 1
    }
    END { exit !matched }
  '; then
    fail 'The original managed Tailnet is unavailable; refusing to resume on a different network.'
  fi
  systemctl --user is-active --quiet device-compat.service || systemctl --user start device-compat.service \
    || fail 'Could not restart the prepared Compat service.'
  data_plane="http://$address:8192"
  monitor_file="$install_dir/monitor-token"
  control_file=
  if [[ $control_flag == yes ]]; then control_file="$install_dir/control-token"; fi
  finish_onboarding || fail 'Hub enrollment is still pending. Retry with the original command.'
  rm -f -- "$checkpoint"
  printf 'device-compat is enrolled and running on %s.\n' "$data_plane"
  exit 0
fi

profile=${DEVICE_COMPAT_HOST:-}
if [[ -z "$profile" ]]; then
  prompt_on_terminal 'Device profile (rebecca or spark): ' profile \
    || fail 'Set DEVICE_COMPAT_HOST to rebecca or spark for non-interactive setup.'
fi
strata_config=${DEVICE_COMPAT_STRATA_CONFIG:-$HOME/Services/strata/strata-nvfp4-coexist.json}
static_profile=${DEVICE_COMPAT_STATIC_PROFILE:-}
case "$profile" in
  rebecca)
    role=rebecca; memory=host-only; breeze=1
    [[ -n "$headscale_login" || -n "$static_profile" || ( -f "$strata_config" && -r "$strata_config" ) ]] \
      || fail "Strata config missing: $strata_config (set DEVICE_COMPAT_STRATA_CONFIG)." ;;
  spark)
    role=spark-head; memory=unified; breeze=0
    command -v sudo >/dev/null || fail 'Spark control requires sudo.' ;;
  *) fail 'Unsupported device profile. Choose rebecca or spark.' ;;
esac

install_system_tailnet_client() (
  set -e
  command -v apt-get >/dev/null || fail 'Automatic Tailscale installation requires a supported Debian or Ubuntu system.'
  # os-release is a root-managed system file; never run a vendor shell script as root.
  . /etc/os-release
  local channel=${VERSION_CODENAME:-} keyring=/usr/share/keyrings/tailscale-archive-keyring.gpg
  case "${ID:-}/$channel" in
    ubuntu/jammy|ubuntu/noble|debian/bookworm|debian/trixie) ;;
    *) fail 'Automatic Tailscale installation supports Ubuntu 22.04/24.04 and Debian 12/13.' ;;
  esac
  local scratch source=/etc/apt/sources.list.d/tailscale.list
  scratch=$(mktemp -d)
  trap 'rm -rf -- "$scratch"' EXIT
  if [[ ! -e $source ]]; then
    if [[ ! -e $keyring ]]; then
      curl --proto '=https' -fsS --max-time 30 "https://pkgs.tailscale.com/stable/$ID/$channel.noarmor.gpg" -o "$scratch/keyring"
      sudo -n install -m 0644 "$scratch/keyring" "$keyring"
    fi
    printf 'deb [signed-by=%s] https://pkgs.tailscale.com/stable/%s %s main\n' "$keyring" "$ID" "$channel" > "$scratch/list"
    sudo -n install -m 0644 "$scratch/list" "$source"
  fi
  sudo -n apt-get update
  sudo -n apt-get install -y tailscale
)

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

tailnet_address() {
  local ip
  ip=$(tailscale ip -4) || fail 'A connected Tailscale instance is required.'
  [[ "$ip" =~ ^100\.(6[4-9]|[7-9][0-9]|1[01][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}$ ]] \
    || fail 'No Tailscale IPv4 address in the supported range.'
  printf '%s' "$ip"
}
require_logged_out() {
  local status
  status=$(tailscale status --json) || fail 'Start the Tailscale service before onboarding.'
  grep -Eq '"BackendState"[[:space:]]*:[[:space:]]*"NeedsLogin"' <<<"$status" \
    || fail 'Tailscale is not logged out. This installer will not disconnect an existing Tailnet.'
}
if [[ -z "$headscale_login" ]]; then
  command -v tailscale >/dev/null || fail 'This Hub requires a device already on its Tailnet.'
  address=$(tailnet_address)
else
  command -v loginctl >/dev/null || fail 'Managed onboarding requires systemd-logind.'
  if ! sudo -n true >/dev/null 2>&1; then
    (sudo -v </dev/tty) || fail 'Managed Tailnet onboarding requires sudo; authorize it in a terminal.'
  fi
fi
default_name=$(hostname -s) && [[ -n "$default_name" ]] || fail 'Unable to determine the hostname.'
systemctl --user show-environment >/dev/null || fail 'A running systemd user manager is required.'

[[ ! -e "$unit_path" && ! -L "$unit_path" && ! -e "$install_dir" && ! -L "$install_dir" ]] \
  || fail 'Existing device-compat installation; use the enrollment CLI instead.'

device_name=${DEVICE_COMPAT_DEVICE_NAME:-}
if [[ -z "$device_name" ]]; then
  prompt_on_terminal "Device name [$default_name]: " device_name || device_name=$default_name
fi
[[ "$device_name" == *[![:space:]]* ]] || device_name=$default_name
[[ $device_name != *$'\n'* && $device_name != *$'\r'* ]] || fail 'Device name must fit on one line.'

mkdir "$install_dir" || fail 'Existing device-compat directory; use the enrollment CLI instead.'
unit_installed=0
joined_tailnet=0
linger_enabled=0
login_user=$(id -un)
cleanup() {
  if [[ "$unit_installed" == 1 ]]; then
    systemctl --user disable --now device-compat.service >/dev/null 2>&1 || true
    rm -f -- "$unit_path"
    systemctl --user daemon-reload >/dev/null 2>&1 || true
  fi
  rm -rf -- "$install_dir"
  if [[ "$joined_tailnet" == 1 ]]; then sudo -n tailscale logout >/dev/null 2>&1 || true; fi
  if [[ "$linger_enabled" == 1 ]]; then sudo -n loginctl disable-linger "$login_user" >/dev/null 2>&1 || true; fi
}
trap cleanup EXIT

printf 'Fetching the device-compat binary (%s)...\n' "$goarch"
curl -fsSL --retry 3 "$DEVICE_COMPAT_HUB_URL/device-compat/binary?arch=$goarch&token=$DEVICE_COMPAT_ENROLL_TOKEN" \
  -o "$install_dir/device-compat"
chmod 0700 "$install_dir/device-compat"
monitor_file=
control_file=
if [[ -n "$headscale_login" ]]; then
  monitor_file="$install_dir/monitor-token"
  # Check the commands the Spark controller needs without using cached sudo
  # authorization. Never change a mode during onboarding.
  if [[ $profile == spark && -z $static_profile ]]; then
    control_file="$install_dir/control-token"
    for unit in tensorfold-glm53.service tensorfold-dsv41.service; do
      if [[ $(systemctl show --property=LoadState --value "$unit") != loaded ]] \
        || ! allows_unattended_root_command /usr/bin/systemctl enable --now "$unit" \
        || ! allows_unattended_root_command /usr/bin/systemctl enable "$unit" \
        || ! allows_unattended_root_command /usr/bin/systemctl disable --now "$unit"; then
        control_file=
        break
      fi
    done
  fi
  if [[ $profile == rebecca && -z $static_profile ]]; then
    if breeze=$(HARDWARE_CONTROL_ROLE=rebecca HARDWARE_CONTROL_STATE_FILE="$install_dir/state/operation.json" \
      HARDWARE_CONTROL_STRATA_CONFIG="$strata_config" "$install_dir/device-compat" probe-rebecca-control); then
      control_file="$install_dir/control-token"
    else
      breeze=0
      printf 'Continuing without mode control; the probe above explains what is missing.\n' >&2
    fi
  fi
  if [[ -z $control_file && -z $static_profile ]]; then
    static_profile=$(DEVICE_COMPAT_HOST="$profile" "$install_dir/device-compat" discover)
  fi
fi
if [[ -n $static_profile && ! $static_profile =~ ^[a-z0-9][a-z0-9-]{0,63}$ ]]; then
  fail 'Invalid static inference profile.'
fi
if [[ -n "$headscale_login" ]]; then
  if ! command -v tailscale >/dev/null; then
    printf 'Installing the Tailscale client...\n'
    install_system_tailnet_client
  fi
  if ! systemctl is-active --quiet tailscaled.service; then
    sudo -n systemctl enable --now tailscaled.service || fail 'Could not start the Tailscale service.'
  fi
  require_logged_out
  printf 'Joining the Hub Tailnet...\n'
  join_key=$(mktemp "$install_dir/.tailnet-key.XXXXXX")
  printf 'header = "Authorization: Bearer %s"\n' "$DEVICE_COMPAT_ENROLL_TOKEN" | \
    curl --config - -fsS --max-time 20 -X POST "$DEVICE_COMPAT_HUB_URL/device-compat/tailnet-key" -o "$join_key" \
    || fail 'The Hub could not issue a Tailnet key. Revoke this enrollment before requesting another.'
  [[ -s "$join_key" ]] || fail 'The Hub returned no Tailnet key.'
  require_logged_out
  joined_tailnet=1
  sudo -n tailscale up --login-server="$headscale_login" --auth-key="file:$join_key" --force-reauth \
    --accept-dns=false --accept-routes=false --ssh=false --timeout=45s \
    || fail 'Could not join the Hub Tailnet. Revoke this enrollment before requesting another.'
  rm -f -- "$join_key"
  address=$(tailnet_address)
fi
data_plane="http://$address:8192"
data_token=$(openssl rand -hex 32)
openssl rand -hex 32 > "$install_dir/control-token"
printf '%s\n' "$data_token" > "$install_dir/data-token"
if [[ -n "$monitor_file" ]]; then
  openssl rand -hex 32 > "$monitor_file"
  linger=$(loginctl show-user "$login_user" --property=Linger --value) || fail 'Could not check whether Compat will be started after reboot.'
  if [[ $linger != yes ]]; then
    sudo -n loginctl enable-linger "$login_user" || fail 'Could not enable reboot recovery for Compat.'
    linger_enabled=1
  fi
fi
mkdir -p "$install_dir/state" "$unit_dir"

cat > "$install_dir/device-compat.env" <<ENV
DEVICE_COMPAT_HOST=$profile
DEVICE_COMPAT_STATIC_PROFILE=$static_profile
DEVICE_COMPAT_PORT=8192
DEVICE_COMPAT_BIND=$address
DEVICE_COMPAT_HUB_URL=$DEVICE_COMPAT_HUB_URL
DEVICE_COMPAT_CONTROL_TOKEN_FILE=$install_dir/control-token
DEVICE_COMPAT_MONITOR_TOKEN_FILE=$monitor_file
DEVICE_COMPAT_TOKEN_FILE=$install_dir/data-token
DEVICE_COMPAT_ENROLL_STATE_FILE=$install_dir/enrollment.json
HARDWARE_CONTROL_ROLE=$role
HARDWARE_CONTROL_STATE_FILE=$install_dir/state/operation.json
HARDWARE_CONTROL_STRATA_CONFIG=$strata_config
HARDWARE_CONTROL_MANAGE_BREEZE_TTS=$breeze
DEVICE_COMPAT_SKIP_BREEZE_RECONCILE=${headscale_login:+1}
HARDWARE_MEMORY_ARCHITECTURE=$memory
ENV

unit_installed=1
cat > "$unit_path" <<'UNIT'
[Unit]
Description=device-compat (control + monitor + data planes)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=%h/.device-compat/device-compat.env
ExecStart=%h/.device-compat/device-compat
Restart=on-failure
RestartSec=10

[Install]
WantedBy=default.target
UNIT
systemctl --user daemon-reload
systemctl --user enable --now device-compat.service

# Confirm the exact inference credential works and the engine profile is ready
# before spending a single-use token or creating any Hub records.
ready=0
for ((attempt=0; attempt<30; attempt++)); do
  if curl --noproxy '*' -fsS --max-time 2 -H "Authorization: Bearer $data_token" \
    "$data_plane/models" >/dev/null 2>&1 && { [[ -z "$monitor_file" ]] || \
    curl --noproxy '*' -fsS --max-time 2 -H "Authorization: Bearer $data_token" "$data_plane/metrics" >/dev/null 2>&1; }; then
    ready=1
    break
  fi
  sleep 1
done
if [[ "$ready" != 1 ]]; then
  journalctl --user -u device-compat -n 20 --no-pager >&2 || true
  fail 'The device-compat listener or engine profile did not become ready; enrollment was not submitted.'
fi

if [[ -n "$monitor_file" ]]; then
  control_flag=no
  if [[ -n "$control_file" ]]; then control_flag=yes; fi
  printf '%s\n' "$(onboarding_fingerprint)" "$profile" "$device_name" "$address" "$control_flag" > "$checkpoint.tmp"
  mv -f -- "$checkpoint.tmp" "$checkpoint"
  # The prepared service, node, and local credentials belong to this pending
  # enrollment. Keep them until the Hub verifies them or the operator revokes.
  trap - EXIT
  finish_onboarding || fail 'Hub enrollment is pending. Retry with the original command; the prepared service was retained.'
  rm -f -- "$checkpoint"
else
  finish_onboarding
  trap - EXIT
fi
printf 'device-compat is enrolled and running on %s.\n' "$data_plane"
if [[ -n $control_file || -z $headscale_login && -z $static_profile ]]; then
  printf 'Control credential file: %s/control-token\n' "$install_dir"
fi

# Shared Linux installer. Enrollment credentials are only passed to the
# short-lived registration commands, never to curl, systemd or the service.
set -euo pipefail
umask 077
fail() { printf '%s\n' "$*" >&2; exit 1; }
: "${HUB_ENGINE_HUB_URL:?Use the command issued by Hub Admin}"
mode=${1:-}
if (($#)); then
  [[ $# == 1 && ( $mode == --check || $mode == --update ) ]] || fail 'Expected --check or --update.'
  unset TOKEN
else
  [[ ${TOKEN:-} =~ ^[a-zA-Z0-9_-]{22}$ ]] || fail 'Missing or invalid TOKEN. Copy a fresh command from Admin → Engine Enrollment.'
fi
export -n TOKEN
[[ $(uname -s) == Linux ]] || fail 'Expected Linux or macOS.'
case $(uname -m) in
  x86_64) arch=amd64 ;;
  aarch64|arm64) arch=arm64 ;;
  *) fail 'Expected Linux amd64 or arm64.' ;;
esac
missing=()
for tool in curl sha256sum gzip systemctl loginctl flock od awk stat; do
  if ! reason=$(command -v "$tool" 2>&1); then
    missing+=("$tool is required (original error: ${reason:-$tool not found on PATH}); install curl, coreutils, gzip, systemd, util-linux and awk")
  fi
done
if [[ ${HUB_ENGINE_ASSUME_SYSTEMD:-} != 1 ]]; then
  if ! reason=$(systemctl --user show-environment 2>&1 >/dev/null); then
    missing+=("systemd user session required (original error: $reason); log into a systemd session and check XDG_RUNTIME_DIR")
  fi
  if ! reason=$(loginctl show-user "$(id -un)" --property=Linger --value 2>&1); then
    missing+=("systemd-logind session required (original error: $reason); log in with systemd-logind")
  fi
fi
if ((${#missing[@]})); then
  printf 'Installer stopped before downloading or changing anything:\n' >&2
  printf '  - %s\n' "${missing[@]}" >&2
  exit 1
fi
case ${HUB_ENGINE_MONITOR_ONLY:-0} in 0|1) ;; *) fail 'Invalid HUB_ENGINE_MONITOR_ONLY.' ;; esac
case ${HARDWARE_MEMORY_ARCHITECTURE:-} in ''|host-only|unified) ;; *) fail 'Invalid HARDWARE_MEMORY_ARCHITECTURE.' ;; esac
binary_url="$HUB_ENGINE_HUB_URL/engine/binary?arch=$arch"
# Public downloads. Do not forward credentials or follow redirects to a
# different host. The digest describes the compressed bytes on the wire.
if ! headers=$(curl --silent --show-error --head --retry 5 --retry-all-errors --retry-delay 2 \
  --retry-max-time 60 --max-time 15 --dump-header - --output /dev/null --write-out '%{http_code}' "$binary_url"); then
  fail 'Could not reach the Hub. This check is read-only and does not consume the token; retry this same command.'
fi
status=${headers##*$'\n'}
[[ $status == 200 ]] || fail "Could not download the daemon (HTTP $status). Retry this same command."
digest=$(awk '{sub(/\r$/, "")} /^HTTP\// {d=""} tolower($1)=="x-engine-artifact-sha256:" {d=$2} END {print d}' <<<"$headers")
[[ $digest =~ ^[a-f0-9]{64}$ ]] || fail 'The Hub did not publish a valid daemon download digest.'
exec 8<"$HOME"
flock -x 8
root="$HOME/.rinca/engine"
unit_dir="$HOME/.config/systemd/user"
unit="$unit_dir/hub-engine-daemon.service"
old_unit="$unit_dir/hub-engine-daemon-managed.service"
binary="$root/hub-engine-daemon"
for path in "$HOME/.rinca" "$root" "$unit" "$old_unit" "$binary" "$root/runtime.json" "$root/pairings" "$root/daemon-artifact-sha256"; do
  [[ ! -L $path ]] || fail "Unexpected symlink: $path"
done
marker="$root/daemon-artifact-sha256"
if [[ -n $mode ]]; then
  [[ -f $binary && -x $binary && -f $root/runtime.json && -d $root/pairings && -f $unit ]] &&
    grep -Fxq 'ExecStart=%h/.rinca/engine/hub-engine-daemon runtime-run' "$unit" ||
    fail 'No unified Rinca Engine installation found. Enroll first.'
  [[ ! -e $marker || -f $marker ]] || fail 'Invalid artifact marker.'
else
  mkdir -p "$root" "$unit_dir"
fi
[[ $(stat -c '%u:%a' "$root") == "$(id -u):700" ]] || fail 'Expected private ~/.rinca/engine (owner only).'
if [[ -n $mode ]]; then
  if [[ -f $marker && $(<"$marker") == "$digest" ]]; then
    echo 'Rinca Engine is up to date.'; exit 0
  fi
  if [[ $mode == --check ]]; then echo 'Rinca Engine differs from this Hub.'; exit 0; fi
fi
work=$(mktemp -d "$root/.install.XXXXXXXX")
service=hub-engine-daemon.service
stopped=()
swapped=0
rollback() {
  if ((swapped)); then
    systemctl --user stop "$service" >/dev/null 2>&1 || true
    if [[ -f $work/previous ]]; then mv -f "$work/previous" "$binary"; fi
    if [[ -f $work/unit ]]; then mv -f "$work/unit" "$unit"; else rm -f "$unit"; fi
    rm -f "$root/daemon-artifact-sha256"
    systemctl --user daemon-reload || true
    if [[ -f $unit && -x $binary && ${#stopped[@]} == 0 ]]; then systemctl --user start "$service" || true; fi
  fi
  if ((${#stopped[@]})); then systemctl --user start "${stopped[@]}" || true; fi
  rm -rf -- "$work"
}
trap rollback EXIT
candidate=$binary
if [[ ! -x $binary || ! -f $root/daemon-artifact-sha256 || $(<"$root/daemon-artifact-sha256") != "$digest" ]]; then
  printf 'Downloading Rinca Engine for Linux %s...\n' "$arch"
  curl --fail --silent --show-error --retry 5 --retry-all-errors --retry-delay 2 --max-time 600 "$binary_url" --output "$work/download"
  actual=$(sha256sum < "$work/download")
  [[ ${actual%% *} == "$digest" ]] || fail 'The daemon download changed or is corrupt; retry the same enrollment command.'
  scratch="$work/daemon"
  if [[ $(od -An -N2 -tx1 "$work/download" | tr -d '[:space:]') == 1f8b ]]; then
    gzip -dc "$work/download" > "$scratch"
  else
    mv "$work/download" "$scratch"
  fi
  chmod 0700 "$scratch"
  candidate=$scratch
fi
export HUB_ENGINE_HUB_URL
# A binary-only update never stages or replays registration. Keep the unit intact.
if [[ $mode == --update ]]; then
  running=0
  case $(systemctl --user is-active "$service" || :) in
    active) running=1 ;;
    inactive|failed) ;;
    *) fail 'Cannot determine stable Engine service state; retry later.' ;;
  esac
  cp -p "$binary" "$work/previous"
  if [[ -f $marker ]]; then cp -p "$marker" "$work/marker"; fi
  printf '%s\n' "$digest" > "$work/digest"
  restore_update() {
    if ((running)); then systemctl --user stop "$service" || true; fi
    mv -f "$work/previous" "$binary"
    if [[ -f $work/marker ]]; then mv -f "$work/marker" "$marker"; else rm -f "$marker"; fi
    if ((running)); then systemctl --user start "$service"; fi
    rm -rf -- "$work"
  }
  trap restore_update EXIT
  mv -f "$candidate" "$binary"
  if ((running)); then
    systemctl --user restart "$service"
    sleep 2
    systemctl --user is-active --quiet "$service" || fail 'Updated Engine failed to start; rolling back.'
  fi
  mv -f "$work/digest" "$marker"
  trap - EXIT
  rm -rf -- "$work"
  echo 'Rinca Engine updated.'
  exit 0
fi
# Verify the private registration before interrupting a legacy runtime.
TOKEN="$TOKEN" "$candidate" runtime-check
if [[ -f $unit ]] && ! grep -Fxq 'ExecStart=%h/.rinca/engine/hub-engine-daemon runtime-run' "$unit"; then
  grep -Fxq 'ExecStart=%h/.hub-engine-daemon/hub-engine-daemon' "$unit" || fail "Unrecognized service; inspect $unit before retrying."
  stopped+=("$service")
fi
if [[ -f $old_unit ]]; then
  grep -Fxq 'ExecStart=%h/.hub-engine-daemon-managed/hub-engine-daemon' "$old_unit" || fail "Unrecognized service; inspect $old_unit before retrying."
  stopped+=(hub-engine-daemon-managed.service)
fi
if ((${#stopped[@]})); then systemctl --user stop "${stopped[@]}"; fi
login_user=$(id -un)
if [[ $(loginctl show-user "$login_user" --property=Linger --value) != yes ]]; then
  sudo -n loginctl enable-linger "$login_user" || sudo loginctl enable-linger "$login_user" </dev/tty || fail 'Enable loginctl linger for the daemon user.'
fi
if [[ -f $unit ]]; then cp -p "$unit" "$work/unit"; fi
if [[ $candidate != "$binary" ]]; then
  swapped=1
  if [[ -f $binary ]]; then cp -p "$binary" "$work/previous"; fi
  mv -f "$candidate" "$binary"
  printf '%s\n' "$digest" > "$work/digest"
  mv -f "$work/digest" "$root/daemon-artifact-sha256"
  # The live runtime must understand the replacement checkpoint before a
  # new installer asks it to release an old same-origin pairing.
  if [[ -f $work/unit ]] && systemctl --user is-active --quiet "$service"; then
    systemctl --user restart "$service"
  fi
fi
TOKEN="$TOKEN" "$binary" runtime-stage
swapped=1
cat > "$work/service" <<'UNIT'
[Unit]
Description=Rinca Engine
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
ExecStart=%h/.rinca/engine/hub-engine-daemon runtime-run
Restart=on-failure
RestartSec=5

[Install]
WantedBy=default.target
UNIT
mv -f "$work/service" "$unit"
systemctl --user daemon-reload
systemctl --user enable --now hub-engine-daemon.service
if [[ -f $old_unit ]]; then
  systemctl --user disable hub-engine-daemon-managed.service
  mv "$old_unit" "$root/legacy-managed.service.bak"
  systemctl --user daemon-reload
fi
# Never revert a successfully staged service after submitting enrollment.
swapped=0
stopped=()
TOKEN="$TOKEN" "$binary" runtime-enroll
unset TOKEN
printf 'Rinca Engine enrollment complete. Hardware monitoring is enabled.\n'

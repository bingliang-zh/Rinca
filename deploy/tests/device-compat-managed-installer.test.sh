#!/usr/bin/env bash
# Exercises the managed installer orchestration without touching the host's
# systemd, Tailnet or sudo. Real node transitions have separate lab coverage.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf -- "$TMP"' EXIT
mkdir "$TMP/bin"
export PATH="$TMP/bin:$PATH"
export FAKE_AGENT="$TMP/fake-agent"
cat > "$TMP/bin/fake" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
case "${0##*/}" in
  uname) if [[ $1 == -s ]]; then echo Linux; else echo aarch64; fi ;;
  hostname) echo managed-spark ;;
  flock) : ;;
  loginctl)
    if [[ ${CUT:-} == host-config && ! -f "$HOME/dropped" ]]; then touch "$HOME/dropped"; kill -KILL "$PPID"; fi
    echo yes ;;
  systemctl)
    printf '%s\n' "$*" >> "$HOME/systemctl.log"
    if [[ ${2:-} == show ]]; then echo not-found; fi
    if [[ ${CUT:-} == service-start && "$*" == '--user enable --now device-compat-managed.service' && ! -f "$HOME/dropped" ]]; then
      touch "$HOME/dropped"; kill -KILL "$PPID"
    fi ;;
  curl)
    if [[ $* == *--head* ]]; then [[ ${CUT:-} != expired ]]; exit; fi
    printf '%s\n' download >> "$HOME/downloads"
    if [[ ${CUT:-} == binary && ! -f "$HOME/dropped" ]]; then
      printf 'partial' > "${@: -1}"
      touch "$HOME/dropped"; kill -KILL "$PPID"; exit 1
    fi
    cp "$FAKE_AGENT" "${@: -1}" ;;
esac
SH
chmod +x "$TMP/bin/fake"
for cmd in uname hostname flock loginctl systemctl curl; do ln -s fake "$TMP/bin/$cmd"; done
cat > "$FAKE_AGENT" <<'SH'
#!/usr/bin/env bash
set -euo pipefail
cut() {
  if [[ ${CUT:-} == "$1" && ! -f "$HOME/dropped" ]]; then touch "$HOME/dropped"; kill -KILL "$PPID"; exit 1; fi
}
[[ $DEVICE_COMPAT_HOST == spark && $DEVICE_COMPAT_DEVICE_NAME == managed-spark && $DEVICE_COMPAT_CONTROL_AVAILABLE == 0 ]]
pairing="$DEVICE_COMPAT_PAIRINGS_DIR/$DEVICE_COMPAT_HUB_INSTANCE_ID"
case "$1" in
  managed-stage)
    mkdir -p "$pairing"
    if [[ ! -f "$pairing/grant" ]]; then
      printf 'admission\n' >> "$HOME/admissions"
      touch "$pairing/grant"
    fi
    cut grant
    touch "$pairing/manifest" ;;
  managed-enroll)
    [[ -f "$pairing/manifest" ]]
    if [[ ! -f "$pairing/node" ]]; then
      printf 'join\n' >> "$HOME/joins"
      touch "$pairing/node"
    fi
    cut join
    touch "$pairing/ready"
    cut readiness
    touch "$pairing/enrolled" ;;
  *) exit 1 ;;
esac
SH
chmod +x "$FAKE_AGENT"
export DEVICE_COMPAT_HOST=spark DEVICE_COMPAT_STATIC_PROFILE=tensorfold-glm
export DEVICE_COMPAT_HUB_URL=https://hub.example.test DEVICE_COMPAT_HEADSCALE_LOGIN_URL=https://headscale.example.test
export DEVICE_COMPAT_HUB_INSTANCE_ID=acf948b8-595e-42bb-b18e-0be35646ec45
export DEVICE_COMPAT_ENROLLMENT_ID=0899c63e-eded-4016-9b04-48e3752d72bb
export DEVICE_COMPAT_ENROLL_TOKEN=fixture-install-token
for phase in binary host-config grant service-start join readiness; do
  export HOME="$TMP/$phase"
  mkdir "$HOME"
  if CUT="$phase" bash "$ROOT/server/compat/managed-enroll.sh"; then exit 1; fi
  [[ -f "$HOME/dropped" ]]
  bash "$ROOT/server/compat/managed-enroll.sh"
  root="$HOME/.device-compat-managed"
  [[ -f "$root/pairings/$DEVICE_COMPAT_HUB_INSTANCE_ID/enrolled" ]]
  [[ $(wc -l < "$HOME/admissions") == 1 && $(wc -l < "$HOME/joins") == 1 ]]
  [[ -f "$HOME/.config/systemd/user/device-compat-managed.service" ]]
  ! grep -q tailscale "$HOME/systemctl.log"
done
export HOME="$TMP/expired"
mkdir "$HOME"
if CUT=expired bash "$ROOT/server/compat/managed-enroll.sh"; then exit 1; fi
[[ ! -e "$HOME/.device-compat-managed" ]]
printf 'Managed Compat installer interruption orchestration passed\n'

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
    if [[ ${CUT:-} == service-start && "$*" == '--user enable --now hub-engine-daemon-managed.service' && ! -f "$HOME/dropped" ]]; then
      touch "$HOME/dropped"; kill -KILL "$PPID"
    fi ;;
  curl)
    if [[ $* == *--head* ]]; then
      if [[ ${CUT:-} == transport ]]; then echo 'curl: transient transport failure' >&2; exit 7; fi
      digest=$(sha256sum < "$FAKE_AGENT")
      case ${CUT:-} in
        expired) printf 403 ;;
        busy) printf 503 ;;
        *) printf 'HTTP/2 200\r\nX-Engine-Artifact-SHA256: %s\r\n\r\n200' "${digest%% *}" ;;
      esac
      exit
    fi
    printf '%s\n' download >> "$HOME/downloads"
    if [[ ${CUT:-} == binary && ! -f "$HOME/dropped" ]]; then
      printf 'partial' > "${@: -1}"
      touch "$HOME/dropped"; kill -KILL "$PPID"; exit 1
    fi
    if [[ ${CUT:-} == digest ]]; then printf 'wrong release' > "${@: -1}"; else cp "$FAKE_AGENT" "${@: -1}"; fi ;;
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
if [[ $1 == discover ]]; then
  echo called >> "$HOME/discovery.log"
  exit 1
fi
[[ $HUB_ENGINE_HOST == spark && $HUB_ENGINE_DEVICE_NAME == managed-spark && $HUB_ENGINE_CONTROL_AVAILABLE == 0 ]]
[[ $HUB_ENGINE_MONITOR_ONLY == "${EXPECTED_MONITOR_ONLY:-0}" ]]
pairing="$HUB_ENGINE_PAIRINGS_DIR/$HUB_ENGINE_HUB_INSTANCE_ID"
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
export HUB_ENGINE_HOST=spark HUB_ENGINE_STATIC_PROFILE=tensorfold-glm
export HUB_ENGINE_HUB_URL=https://hub.example.test HUB_HEADSCALE_LOGIN_URL=https://headscale.example.test
export HUB_ENGINE_HUB_INSTANCE_ID=acf948b8-595e-42bb-b18e-0be35646ec45
export HUB_ENGINE_ENROLLMENT_ID=0899c63e-eded-4016-9b04-48e3752d72bb
export HUB_ENGINE_ENROLL_TOKEN=fixture-install-token
for phase in binary host-config grant service-start join readiness; do
  export HOME="$TMP/$phase"
  mkdir "$HOME"
  if CUT="$phase" bash "$ROOT/server/engine/managed-enroll.sh"; then exit 1; fi
  [[ -f "$HOME/dropped" ]]
  bash "$ROOT/server/engine/managed-enroll.sh"
  root="$HOME/.hub-engine-daemon-managed"
  [[ -f "$root/pairings/$HUB_ENGINE_HUB_INSTANCE_ID/enrolled" ]]
  [[ $(wc -l < "$HOME/admissions") == 1 && $(wc -l < "$HOME/joins") == 1 ]]
  [[ -f "$HOME/.config/systemd/user/hub-engine-daemon-managed.service" ]]
  ! grep -q tailscale "$HOME/systemctl.log"
done
export HOME="$TMP/expired"
mkdir "$HOME"
if CUT=expired bash "$ROOT/server/engine/managed-enroll.sh"; then exit 1; fi
[[ ! -e "$HOME/.hub-engine-daemon-managed" ]]
export HOME="$TMP/transport"
mkdir "$HOME"
if CUT=transport bash "$ROOT/server/engine/managed-enroll.sh" >"$HOME/output" 2>&1; then exit 1; fi
grep -q 'This check is read-only and does not consume the token; retry this same command' "$HOME/output"
[[ ! -e "$HOME/.hub-engine-daemon-managed" ]]
export HOME="$TMP/busy"
mkdir "$HOME"
if CUT=busy bash "$ROOT/server/engine/managed-enroll.sh" >"$HOME/output" 2>&1; then exit 1; fi
grep -q 'HTTP 503).*Retry this same command' "$HOME/output"
[[ ! -e "$HOME/.hub-engine-daemon-managed" ]]

export HOME="$TMP/upgrade"
mkdir "$HOME"
bash "$ROOT/server/engine/managed-enroll.sh"
root="$HOME/.hub-engine-daemon-managed"
bash "$ROOT/server/engine/managed-enroll.sh"
[[ $(wc -l < "$HOME/downloads") == 1 ]]
! grep -q '^--user restart ' "$HOME/systemctl.log"
printf '\n# new release\n' >> "$FAKE_AGENT"
if CUT=digest bash "$ROOT/server/engine/managed-enroll.sh" >"$HOME/output" 2>&1; then exit 1; fi
grep -q 'daemon download changed or is corrupt' "$HOME/output"
! cmp -s "$FAKE_AGENT" "$root/hub-engine-daemon"
! grep -q '^--user restart ' "$HOME/systemctl.log"
bash "$ROOT/server/engine/managed-enroll.sh"
cmp -s "$FAKE_AGENT" "$root/hub-engine-daemon"
[[ $(grep -c '^--user restart hub-engine-daemon-managed.service$' "$HOME/systemctl.log") == 1 ]]
[[ ! -e "$root/daemon-restart-pending" ]]

# Run exactly as curl | bash does: the script is on stdin, while selections
# arrive on its controlling terminal. This host has no loopback engine.
export HOME="$TMP/interactive-worker"
mkdir "$HOME"
log=$(printf '%s\n' 2 spark | HUB_ENGINE_HOST= HUB_ENGINE_STATIC_PROFILE= HUB_ENGINE_MONITOR_ONLY= EXPECTED_MONITOR_ONLY=1 \
  python3 -c 'import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))' \
  bash -c 'bash -s < "$1"' _ "$ROOT/server/engine/managed-enroll.sh")
[[ "$log" == *'Monitor only (worker)'*'Device profile (rebecca or spark):'* ]]
root="$HOME/.hub-engine-daemon-managed"
grep -qx 'HUB_ENGINE_MONITOR_ONLY=1' "$root/runtime.env"
[[ ! -e "$HOME/discovery.log" && -f "$root/pairings/$HUB_ENGINE_HUB_INSTANCE_ID/enrolled" ]]
HUB_ENGINE_HOST= HUB_ENGINE_STATIC_PROFILE= HUB_ENGINE_MONITOR_ONLY= EXPECTED_MONITOR_ONLY=1 \
  python3 -c 'import os, sys; os.setsid(); os.execvp("bash", ["bash", sys.argv[1]])' "$ROOT/server/engine/managed-enroll.sh"
[[ $(wc -l < "$HOME/downloads") == 1 && ! -e "$HOME/discovery.log" ]]

# Preflight: a missing tool must stop the installer before it downloads or
# creates anything, reporting the dependency with the original error and a fix.
export HOME="$TMP/preflight"
mkdir "$HOME"
missing_bin="$TMP/preflight-bin"
mkdir "$missing_bin"
ln -s "$(command -v bash)" "$missing_bin/bash"
for cmd in uname hostname flock loginctl systemctl curl gzip; do ln -s "$TMP/bin/fake" "$missing_bin/$cmd"; done
if output=$(PATH="$missing_bin" HUB_ENGINE_ASSUME_SYSTEMD=1 EXPECTED_MONITOR_ONLY=0 bash "$ROOT/server/engine/managed-enroll.sh" 2>&1); then exit 1; fi
grep -q 'stopped before downloading' <<<"$output"
grep -q 'sha256sum is required' <<<"$output"
grep -q 'original error' <<<"$output"
[[ ! -e "$HOME/.hub-engine-daemon-managed" ]]
[[ ! -e "$HOME/downloads" ]]

printf 'Managed engine-daemon installer interruption orchestration passed\n'

#!/usr/bin/env bash
# Spec 63 mode binding: enroll.sh is the auth-off (trusted-LAN) installer.
# It must never install, start, or query system Tailscale — the fake bin dir
# links a tailscale that fails on ANY invocation to prove the absence.
set -euo pipefail
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
mkdir "$TMP/bin"
export PATH="$TMP/bin:$PATH"

cat >"$TMP/bin/fake" <<'SH'
#!/usr/bin/env bash
set -eu
case "${0##*/}" in
  uname) if [[ $1 == -s ]]; then echo Linux; else echo aarch64; fi ;;
  hostname) echo actual-hostname ;;
  systemctl)
    printf '%s\n' "$*" >> "$HOME/systemctl.log"
    # Fake systemd user manager: the preflight probes must pass silently.
    if [[ ${2:-} == show-environment ]]; then exit 0; fi ;;
  ip)
    # ip route get <ip>: the LAN source address the Hub will reach back on.
    # Real iproute2 resolves nothing: a hostname destination is a hard error.
    [[ $1 == route && $2 == get ]] || exit 1
    [[ $3 =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] \
      || { printf 'Error: any valid prefix is expected rather than "%s".\n' "$3" >&2; exit 2; }
    printf 'default via 192.168.7.1 dev eth0 src %s \n' "${FAKE_ROUTE_LAN:-${FAKE_LAN:-192.168.7.30}}" ;;
  getent)
    # getent ahostsv4 <hub>: resolve the Hub hostname the installer must
    # resolve to an IP before asking iproute2 for the outbound source.
    [[ $1 == ahostsv4 && ${2:-} == hub.example.test && ${FAKE_HUB_UNKNOWN:-0} != 1 ]] || exit 2
    printf '%s  STREAM ai.matrix.test\n' "${FAKE_HUB_IP:-192.168.9.9}" ;;
  loginctl)
    # Preflight reads the Linger property; later the installer only uses
    # `sudo loginctl enable-linger`. Answer the probe, keep linger off.
    if [[ ${2:-} == show-user ]]; then printf 'Linger=no\n'; exit 0; fi
    echo no ;;
  journalctl|sleep) : ;;
  sudo)
    if [[ ${2:-} == loginctl ]]; then
      printf '%s\n' "$*" >> "$HOME/linger.log"
    elif [[ ${2:-} == -k && ${3:-} == -ll ]]; then
      printf 'Sudoers entry: fixture\n    RunAsUsers: root\n    Options: %s\n' "${FAKE_SUDO_OPTION:-!authenticate}"
    fi ;;
  tailscale)
    # Spec 63: the auth-off installer must never touch system Tailscale.
    printf 'FAIL: installer invoked: tailscale %s\n' "$*" >> "$HOME/tailscale.log"
    exit 1 ;;
  openssl)
    if [[ $1 == dgst ]]; then shasum -a 256; exit; fi
    if [[ $2 == -base64 ]]; then printf 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n'; exit; fi
    sequence=0
    if [[ -f "$HOME/openssl-sequence" ]]; then sequence=$(<"$HOME/openssl-sequence"); fi
    printf '%d\n' "$((sequence+1))" > "$HOME/openssl-sequence"
    printf '%064d\n' "$sequence" ;;
  curl)
    if [[ "$*" == *'/engine/binary?arch=arm64&token='* ]]; then
      printf 'download\n' >> "$HOME/downloads"
      case ${FAKE_BINARY:-raw} in
        gzip) gzip -c "$FAKE_AGENT" > "${@: -1}" ;;
        corrupt) printf '\037\213invalid' > "${@: -1}" ;;
        *) cp "$FAKE_AGENT" "${@: -1}" ;;
      esac
    elif [[ "$*" == *'/engine/tailnet-key'* ]]; then
      # An auth-off Hub has no admission to mint (404).
      printf 'FAIL: auth-off installer requested a tailnet key\n' >> "$HOME/tailnet-key.log"
      exit 22
    elif [[ "$*" == *'/models'* ]]; then
      [[ ${FAKE_READY:-0} == 1 ]] || exit 22
      token=$(<"$HOME/.hub-engine-daemon/data-token")
      [[ "$*" == *"Authorization: Bearer $token"*"http://$FAKE_LAN:8192/models" ]]
      grep -q -- '--user enable --now hub-engine-daemon.service' "$HOME/systemctl.log"
      touch "$HOME/profile.ready"
    elif [[ "$*" == *'/metrics'* ]]; then
      [[ -f "$HOME/profile.ready" ]]
      touch "$HOME/metrics.ready"
    else
      exit 1
    fi ;;
esac
SH
chmod +x "$TMP/bin/fake"
for cmd in uname hostname systemctl loginctl journalctl sleep sudo tailscale openssl curl ip getent; do ln -s fake "$TMP/bin/$cmd"; done
export FAKE_AGENT="$TMP/agent"
cat >"$FAKE_AGENT" <<'SH'
#!/usr/bin/env bash
set -eu
if [[ $1 == discover ]]; then
  [[ $HUB_ENGINE_HOST == spark ]]
  echo tensorfold-glm
  exit 0
fi
if [[ $1 == probe-rebecca-control ]]; then
  [[ $HARDWARE_CONTROL_ROLE == rebecca && -w $HARDWARE_CONTROL_STRATA_CONFIG && -n $HARDWARE_CONTROL_STATE_FILE ]]
  echo 1
  exit 0
fi
[[ $1 == enroll ]]
[[ "$HUB_ENGINE_DEVICE_NAME" == "$EXPECTED_DEVICE_NAME" ]]
# The plain flow is the auth-off flow: no pairing identity is in play.
[[ -z ${HUB_ENGINE_HUB_INSTANCE_ID:-} ]]
if [[ ${HUB_ENGINE_MONITOR_ONLY:-0} == 1 ]]; then
  # Spec 63: monitorOnly omits the data plane entirely — no URL, no key.
  [[ -z ${HUB_ENGINE_PUBLIC_URL:-} ]]
else
  [[ -f "$HOME/profile.ready" ]]
  [[ $HUB_ENGINE_PUBLIC_URL == "http://$FAKE_LAN:8192" ]]
fi
# The device token is the only credential the state file carries (spec 63).
cat "$HUB_ENGINE_ENROLL_PROOF_FILE" >> "$HOME/proofs"
if [[ ${FAKE_ENROLL_FAIL:-0} == 1 ]]; then exit 1; fi
printf '{"device_token":"0123456789012345678901234567890123456789abc"}\n' > "$HUB_ENGINE_ENROLL_STATE_FILE"
touch "$HOME/registered"
SH
chmod +x "$FAKE_AGENT"
export HUB_ENGINE_HUB_URL=https://hub.example.test
export HUB_ENGINE_ENROLL_TOKEN=fixture-enrollment
export FAKE_LAN=192.168.7.30 FAKE_READY=1 HUB_ENGINE_ASSUME_SYSTEMD=1
run_without_terminal() {
  python3 -c 'import os, sys; os.setsid(); os.execvp("bash", ["bash", sys.argv[1]])' "$ROOT/server/engine/enroll.sh"
}
for profile in rebecca spark; do
  export HOME="$TMP/$profile" HUB_ENGINE_HOST="$profile"
  mkdir -p "$HOME/Services/strata"
  touch "$HOME/Services/strata/strata-nvfp4-coexist.json"
  if [[ $profile == rebecca ]]; then
    HUB_ENGINE_DEVICE_NAME= EXPECTED_DEVICE_NAME=actual-hostname run_without_terminal > "$HOME/install.out"
    tail -1 "$HOME/install.out" | grep -F 'https://hub.example.test/engine/services/SKILL.md'
    tail -1 "$HOME/install.out" | grep -F "$HOME/.config/rinca/engine-services.json"
    test ! -e "$HOME/.config/rinca/engine-services.json"
  else
    mkdir -p "$HOME/.config/rinca"
    printf '%s\n' 'existing config' > "$HOME/.config/rinca/engine-services.json"
    HUB_ENGINE_DEVICE_NAME='Rack Spark' EXPECTED_DEVICE_NAME='Rack Spark' bash "$ROOT/server/engine/enroll.sh" > "$HOME/install.out"
    if grep -Fq '/engine/services/SKILL.md' "$HOME/install.out"; then exit 1; fi
    grep -qx 'existing config' "$HOME/.config/rinca/engine-services.json"
  fi
  grep -qx "HUB_ENGINE_HOST=$profile" "$HOME/.hub-engine-daemon/hub-engine-daemon.env"
  grep -qx 'HUB_ENGINE_BIND=192.168.7.30' "$HOME/.hub-engine-daemon/hub-engine-daemon.env"
  if [[ $profile == spark ]]; then
    grep -qx 'HARDWARE_CONTROL_ROLE=spark-head' "$HOME/.hub-engine-daemon/hub-engine-daemon.env"
  fi
  grep -q '"device_token"' "$HOME/.hub-engine-daemon/enrollment.json"
  test -f "$HOME/registered"
  if bash "$ROOT/server/engine/enroll.sh" >/dev/null 2>&1; then exit 1; fi
  grep -q '"device_token"' "$HOME/.hub-engine-daemon/enrollment.json"
done

# With the installer supplied on stdin, the prompt must read the controlling terminal.
for entered in '' 'Lab rack'; do
  export HOME="$TMP/interactive-${entered:+custom}/spark"
  mkdir -p "$HOME"
  log=$(printf '%s\n' '' spark "$entered" | HUB_ENGINE_HOST= HUB_ENGINE_DEVICE_NAME= \
    EXPECTED_DEVICE_NAME="${entered:-actual-hostname}" \
    python3 -c 'import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))' \
    bash -c 'bash -s < "$1"' _ "$ROOT/server/engine/enroll.sh")
  [[ "$log" == *'Device usage:'*'Device profile (rebecca or spark):'*'Device name [actual-hostname]:'* && -f "$HOME/registered" ]]
done

# A monitor-only device omits the data plane entirely (spec 63): no LAN
# address is needed, nothing is probed, and the CLI carries the flag.
export HOME="$TMP/monitor-only/spark"
mkdir -p "$HOME"
HUB_ENGINE_MONITOR_ONLY=1 HUB_ENGINE_HOST=spark HUB_ENGINE_DEVICE_NAME='Worker Spark' EXPECTED_DEVICE_NAME='Worker Spark' \
  bash "$ROOT/server/engine/enroll.sh"
test -f "$HOME/registered"
grep -qx 'HUB_ENGINE_MONITOR_ONLY=1' "$HOME/.hub-engine-daemon/hub-engine-daemon.env"
grep -qx 'HUB_ENGINE_BIND=127.0.0.1' "$HOME/.hub-engine-daemon/hub-engine-daemon.env"
[[ ! -e "$HOME/profile.ready" ]]

# The unchanged piped command also works for a worker with no LAN inference
# listener, without mode-selection environment variables.
export HOME="$TMP/interactive-worker"
mkdir "$HOME"
log=$(printf '%s\n' 2 spark 'Spark worker' | HUB_ENGINE_HOST= HUB_ENGINE_MONITOR_ONLY= HUB_ENGINE_DEVICE_NAME= \
  FAKE_READY=0 EXPECTED_DEVICE_NAME='Spark worker' \
  python3 -c 'import os, pty, sys; sys.exit(os.waitstatus_to_exitcode(pty.spawn(sys.argv[1:])))' \
  bash -c 'bash -s < "$1"' _ "$ROOT/server/engine/enroll.sh")
[[ "$log" == *'Monitor only (worker)'*'enrolled on the LAN as a monitor-only device'* ]]
[[ "$log" != *'/engine/services/SKILL.md'* ]]
[[ -f "$HOME/registered" && ! -e "$HOME/profile.ready" ]]

# A pinned LAN address wins over route discovery.
export HOME="$TMP/pinned/spark"
mkdir -p "$HOME"
FAKE_LAN=10.1.2.3 FAKE_ROUTE_LAN=192.168.7.30 HUB_ENGINE_LAN_ADDRESS=10.1.2.3 HUB_ENGINE_HOST=spark HUB_ENGINE_DEVICE_NAME='Pinned Spark' EXPECTED_DEVICE_NAME='Pinned Spark' \
  bash "$ROOT/server/engine/enroll.sh"
grep -qx 'HUB_ENGINE_BIND=10.1.2.3' "$HOME/.hub-engine-daemon/hub-engine-daemon.env"

# A gzip download executes normally. A redeem failure preserves the same
# proof and does not repeat downloads or prompts on the original command.
export HOME="$TMP/resume"
mkdir "$HOME"
if FAKE_BINARY=gzip FAKE_ENROLL_FAIL=1 HUB_ENGINE_HOST=spark HUB_ENGINE_DEVICE_NAME='Resume Spark' EXPECTED_DEVICE_NAME='Resume Spark' \
  bash "$ROOT/server/engine/enroll.sh"; then exit 1; fi
[[ -f "$HOME/.hub-engine-daemon/enrollment.pending" && ! -e "$HOME/registered" ]]
if HUB_ENGINE_ENROLL_TOKEN=other EXPECTED_DEVICE_NAME='Resume Spark' run_without_terminal; then exit 1; fi
HUB_ENGINE_HOST= EXPECTED_DEVICE_NAME='Resume Spark' run_without_terminal
[[ -f "$HOME/registered" && ! -e "$HOME/.hub-engine-daemon/enrollment-proof" ]]
[[ $(wc -l < "$HOME/downloads") == 1 && $(wc -l < "$HOME/proofs") == 2 && $(sort -u "$HOME/proofs" | wc -l) == 1 ]]

export HOME="$TMP/corrupt"
mkdir "$HOME"
if FAKE_BINARY=corrupt HUB_ENGINE_HOST=spark bash "$ROOT/server/engine/enroll.sh"; then exit 1; fi
[[ ! -e "$HOME/.hub-engine-daemon" && ! -e "$HOME/registered" ]]

export HOME="$TMP/no-profile"
mkdir "$HOME"
if output=$(HUB_ENGINE_HOST= run_without_terminal 2>&1); then exit 1; fi
grep -q 'stopped before downloading' <<<"$output"
grep -q 'interactive terminal' <<<"$output"
if output=$(HUB_ENGINE_HOST=unknown run_without_terminal 2>&1); then exit 1; fi
grep -q 'Choose rebecca or spark' <<<"$output"
[[ ! -e "$HOME/registered" && ! -e "$HOME/.hub-engine-daemon" && ! -e "$HOME/systemctl.log" ]]

export HOME="$TMP/failure" FAKE_READY=0 HUB_ENGINE_HOST=spark
mkdir "$HOME"
if bash "$ROOT/server/engine/enroll.sh" >/dev/null 2>&1; then exit 1; fi
[[ ! -e "$HOME/registered" && ! -e "$HOME/.hub-engine-daemon" ]]
grep -q -- '--user disable --now hub-engine-daemon.service' "$HOME/systemctl.log"

# A non-RFC1918 route source is not a LAN address: the auth-off trust
# boundary is the LAN, and a public or CGNAT source is a hard stop.
export HOME="$TMP/no-lan" FAKE_LAN=8.8.8.8 HUB_ENGINE_HOST=spark
mkdir "$HOME"
if bash "$ROOT/server/engine/enroll.sh" >/dev/null 2>&1; then exit 1; fi
[[ ! -e "$HOME/registered" && ! -e "$HOME/.hub-engine-daemon" && ! -e "$HOME/systemctl.log" ]]

export HOME="$TMP/cgnat" FAKE_LAN=100.64.0.9 HUB_ENGINE_HOST=spark
mkdir "$HOME"
if bash "$ROOT/server/engine/enroll.sh" >/dev/null 2>&1; then exit 1; fi
[[ ! -e "$HOME/registered" && ! -e "$HOME/.hub-engine-daemon" ]]

# Regression (rebecca enrollment): the Hub URL names a DNS hostname, and
# real iproute2 refuses hostnames in `ip route get`. The installer must
# resolve the Hub to an IPv4 first; the route lookup then yields the LAN
# source (the hostname alone used to leave lan_address empty here).
export HOME="$TMP/hostname-hub" FAKE_HUB_IP=192.168.9.9 FAKE_LAN=192.168.7.77 FAKE_READY=1 HUB_ENGINE_HOST=spark HUB_ENGINE_DEVICE_NAME='Resolved Spark' EXPECTED_DEVICE_NAME='Resolved Spark'
mkdir "$HOME"
bash "$ROOT/server/engine/enroll.sh"
grep -qx 'HUB_ENGINE_BIND=192.168.7.77' "$HOME/.hub-engine-daemon/hub-engine-daemon.env"

# An unresolvable Hub hostname fails closed with a message naming the host,
# the resolution result, and the pinned-address escape hatch.
export HOME="$TMP/unresolved-hub" FAKE_HUB_UNKNOWN=1 HUB_ENGINE_HOST=spark
mkdir "$HOME"
if output=$(FAKE_HUB_UNKNOWN=1 bash "$ROOT/server/engine/enroll.sh" 2>&1); then exit 1; fi
grep -q 'hub.example.test' <<<"$output"
grep -q 'HUB_ENGINE_LAN_ADDRESS' <<<"$output"
[[ ! -e "$HOME/registered" && ! -e "$HOME/.hub-engine-daemon" ]]

# Preflight: a missing tool must stop the installer before it downloads or
# creates anything, reporting the dependency with the original error and a fix.
export HOME="$TMP/preflight"
mkdir "$HOME"
missing_bin="$TMP/preflight-bin"
mkdir "$missing_bin"
ln -s "$(command -v bash)" "$missing_bin/bash"
for cmd in uname hostname flock loginctl systemctl curl gzip openssl ip getent; do ln -s "$TMP/bin/fake" "$missing_bin/$cmd"; done
if output=$(PATH="$missing_bin" HUB_ENGINE_HOST=spark HUB_ENGINE_DEVICE_NAME=Preflight EXPECTED_DEVICE_NAME=Preflight bash "$ROOT/server/engine/enroll.sh" 2>&1); then exit 1; fi
grep -q 'stopped before downloading' <<<"$output"
grep -q 'od is required' <<<"$output"
grep -q 'original error' <<<"$output"
[[ ! -e "$HOME/.hub-engine-daemon" && ! -e "$HOME/downloads" && ! -e "$HOME/systemctl.log" ]]

# Spec 63: the whole run never touched system Tailscale or requested an
# admission key.
[[ ! -e "$HOME/tailscale.log" && ! -e "$HOME/tailnet-key.log" ]]
for dir in "$TMP"/*/ "$TMP"/*/*/; do
  if [[ -e "$dir/tailscale.log" || -e "$dir/tailnet-key.log" ]]; then exit 1; fi
done
printf 'engine-daemon trusted-LAN installer regressions passed\n'
